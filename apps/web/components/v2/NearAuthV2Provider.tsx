'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DirectLoginResult } from '@/lib/v2/direct-login';
import type { RecoveryIntent } from '@/lib/v2/studio-recovery';
import type { StudioKey } from '@/lib/v2/direct-studio';
import type { DirectWallet } from '@/lib/v2/direct-wallet';
import { hexEncode } from '@/lib/crypto/codec';
import { loadDeviceKey } from '@/lib/v2/device-key';
import { DEVICE_LINK_ENABLED } from '@/lib/v2/devices';
import { getProvider, viewContract } from '@/lib/near';
import { temporaryViewFailure } from '@/lib/near-view';
import type { CkdTrustRoot } from '@/lib/ticket-keys/ckd';
import { v2Config, type V2Config } from '@/lib/v2/config';
import { privateSignIn } from '@/lib/v2/private-login';
import { setForceLogin, signInPrompt } from '@/lib/v2/sign-in-prompt';
import { addGateKey, canUnlock, pendingGates as pendingGatesOf, type PendingGate, type UnlockState } from '@/lib/v2/gates';
import { createRelayerClient, relayerSubmitter, type InviteResult } from '@/lib/v2/relayer-client';
import type { GateKey, ViewContract } from '@/lib/v2/tickets';

export type V2Session =
    | { status: 'signed_out' }
    | { status: 'signing_in' }
    | {
        status: 'signed_in'; accountId: string; publicKey: string;
        deviceSession?: string;
        direct?: { userId: string; linkToken: string | null; googleLogin?: boolean; loginId: string };
        studio?: StudioKey;
        /** The signed-in viewer still needs to prove ownership of the existing Studio. */
        studioRecovery?: RecoveryIntent;
        wallet?: DirectWallet;
        /** A private viewer has no on-chain account. accountId is a local cache key only. */
        viewerOnly?: boolean;
        confirmation?: { busy: true } | { busy: false; error: string };
        /** The in-memory input to the ticket KDF for new purchases. */
        ckdKey: Uint8Array;
        /** Every secret this session holds, current gate first; retired gates are added by `unlockGate`. */
        gateKeys: GateKey[];
    }
    | { status: 'error'; error: string };

export type { PendingGate } from '@/lib/v2/gates';

interface V2AuthContext {
    config: V2Config;
    session: V2Session;
    invite: InviteResult | { error: string } | null;
    view: ViewContract;
    /** Retired gates not unlocked yet; empty while only one gate is trusted. */
    pendingGates: PendingGate[];
    completeDirect: (login: DirectLoginResult, creator: boolean) => Promise<void>;
    connectWallet: () => Promise<void>;
    disconnectWallet: () => void;
    signIn: (options?: { inviteCode?: string; creator?: boolean }) => void;
    /** One more NEAR Auth sign-in, bound to a retired gate, to find tickets bought with its secret. */
    unlockGate: (gateAccountId: string) => void;
    signOut: () => void;
    deviceRemoved: () => void;
    beginSelfRemoval: () => (removed: boolean, partial: boolean) => void;
}

function errorCode(error: unknown): string {
    if (error instanceof Error && error.message === 'near_view_http_429') return 'rate_limited';
    if (temporaryViewFailure(error)) return 'rpc_unavailable';
    return error instanceof Error && /^[a-z_]{1,64}$/.test(error.message) ? error.message : 'sign_in_failed';
}

const Context = createContext<V2AuthContext | null>(null);

// Reads go through the app's own RPC endpoints, never the relayer, so a relayer cannot also
// choose the account the CKD result is checked against.
const view: ViewContract = (contractId, method, args) => viewContract(getProvider(), contractId, method, args);

/** Holds the V2 sign-in in memory only: a reload signs out, and nothing is written to storage. */
export function NearAuthV2Provider({ children }: { children: ReactNode }) {
    const config = useMemo(() => v2Config(), []);
    const [session, setSession] = useState<V2Session>({ status: 'signed_out' });
    const [invite, setInvite] = useState<InviteResult | { error: string } | null>(null);
    const [unlocking, setUnlocking] = useState<UnlockState>({});
    const generation = useRef(0);
    const activeLogin = useRef<AbortController | null>(null);
    useEffect(() => () => activeLogin.current?.abort(), []);
    const removingSelf = useRef<{ revoked: boolean } | null>(null);
    const [retired, setRetired] = useState<readonly CkdTrustRoot[]>([]);

    const walletGeneration = useRef(0);
    const connecting = useRef(false);
    const endSession = useCallback((deviceSession: string) => {
        if (!config?.direct) return;
        void fetch(config.relayerUrl + '/v1/identity/logout', {
            method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error', keepalive: true,
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_session: deviceSession }),
        }).catch(() => undefined);
    }, [config]);

    const disconnectWallet = useCallback(() => {
        walletGeneration.current++;
        connecting.current = false;
        if (config?.direct?.walletEnabled) {
            void import('@/lib/v2/direct-wallet').then(m => m.disconnectDirectWallet()).catch(() => undefined);
        }
        setSession(previous => previous.status === 'signed_in' && previous.wallet
            ? { ...previous, wallet: undefined, gateKeys: previous.gateKeys.filter(k => !k.gateAccountId.startsWith('wallet:')) }
            : previous);
    }, [config]);

    const connectWallet = useCallback(async () => {
        if (!config?.direct?.walletEnabled || session.status !== 'signed_in' || !session.direct || session.wallet || connecting.current) {
            throw new Error('wallet_unavailable');
        }
        connecting.current = true;
        const op = ++walletGeneration.current;
        try {
            const { connectDirectWallet } = await import('@/lib/v2/direct-wallet');
            if (op !== walletGeneration.current) throw new Error('wallet_cancelled');
            const wallet = await connectDirectWallet(config);
            if (op !== walletGeneration.current) throw new Error('wallet_cancelled');
            const gateAccountId = 'wallet:' + wallet.accountId + ':' + wallet.publicKey;
            setSession(previous => previous.status === 'signed_in' && previous.deviceSession === session.deviceSession
                ? { ...previous, wallet, gateKeys: [...previous.gateKeys, { gateAccountId, ckdKey: wallet.ckdKey }] }
                : previous);
        } finally {
            if (op === walletGeneration.current) connecting.current = false;
        }
    }, [config, session]);

    const completeDirect = useCallback(async (login: DirectLoginResult, creator: boolean) => {
        const previous = session.status === 'signed_in' ? session : null;
        if (!config?.direct || (previous && previous.direct?.userId !== login.accountId)) throw new Error('account_changed');
        const current = ++generation.current;
        const controller = new AbortController();
        activeLogin.current?.abort();
        activeLogin.current = controller;
        const isStudio = creator || !!previous?.studio;
        let studio: StudioKey | undefined;
        let studioRecovery: RecoveryIntent | undefined;
        if (isStudio && config.direct.recoveryEnabled) {
            const { openStudio } = await import('@/lib/v2/studio-recovery');
            const access = await openStudio({ config, userId: login.accountId, deviceSession: login.deviceSession,
                view, signal: controller.signal });
            studio = access.studio;
            studioRecovery = access.recovery;
        } else if (isStudio) {
            const { loadStudioKey } = await import('@/lib/v2/direct-studio');
            studio = await loadStudioKey(config, login.accountId);
        }
        if (studio) {
            controller.signal.throwIfAborted();
            const hash = hexEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(login.deviceSession))));
            const signature = await studio.sign(['youtick.studio.v1', config.auth.network, config.marketContractId, 'register',
                studio.creatorId, hash].join('\n'));
            const response = await fetch(config.relayerUrl + '/v1/studio/register', {
                method: 'POST', cache: 'no-store', redirect: 'error', credentials: 'omit',
                headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
                body: JSON.stringify({ device_session: login.deviceSession, creator_public_key: studio.publicKey, signature }),
            });
            if (response.status === 409) throw new Error('studio_key_mismatch');
            if (response.status !== 200 || (await response.json()).creator_id !== studio.creatorId) throw new Error('studio_unavailable');
        }
        if (current !== generation.current || controller.signal.aborted) throw new Error('login_cancelled');
        if (previous?.wallet || connecting.current) disconnectWallet();
        if (previous?.deviceSession && previous.deviceSession !== login.deviceSession) endSession(previous.deviceSession);
        setSession({
            status: 'signed_in', accountId: studio?.creatorId ?? 'viewer:' + crypto.randomUUID(),
            publicKey: studio?.publicKey ?? '', studio, studioRecovery, deviceSession: login.deviceSession, viewerOnly: !studio,
            ckdKey: login.ckdKey, gateKeys: login.gateKeys,
            // Reset consent on a new login without exposing the session bearer in React keys.
            direct: { userId: login.accountId, linkToken: login.linkToken, googleLogin: login.googleLogin, loginId: crypto.randomUUID() },
        });
    }, [config, session, disconnectWallet, endSession]);

    const signIn = useCallback((options: { inviteCode?: string; creator?: boolean } = {}) => {
        if (!config || config.direct || !config.auth.provider || session.status === 'signing_in') return;
        const auth = config.auth;
        const previous = config.privateLoginFingerprint && session.status === 'signed_in' ? session : null;
        if (previous?.confirmation?.busy) return;
        const failed = (error: string) => setSession(previous
            ? { ...previous, confirmation: { busy: false, error } }
            : { status: 'error', error });
        activeLogin.current?.abort();
        // Opened in the click handler so the browser does not block it; the URL is set later.
        const popup = window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!popup) {
            failed('popup_blocked');
            return;
        }
        const current = ++generation.current;
        setSession(previous ? { ...previous, confirmation: { busy: true } } : { status: 'signing_in' });
        setInvite(null);
        setUnlocking({});
        const controller = new AbortController();
        activeLogin.current = controller;
        const deviceKeyHash = DEVICE_LINK_ENABLED ? async () => {
            const device = await loadDeviceKey({ network: config.auth.network, contractId: config.marketContractId, origin: window.location.origin });
            return hexEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(device.sessionPublicKey))));
        } : undefined;
        const client = createRelayerClient({ relayerUrl: config.relayerUrl, deviceKeyHash, signal: controller.signal });
        const context = { popup, redirectUri: window.location.origin, view,
            prompt: DEVICE_LINK_ENABLED || previous ? 'login' as const : signInPrompt() };
        // Never initialize the BLS implementation for a managed viewer.
        const classicLogin = async () => {
            try {
                const [{ ckdGates }, { signInWithCkd }] = await Promise.all([
                    import('@/lib/ticket-keys/ckd'), import('@/lib/near-auth/ckd-sign-in'),
                ]);
                controller.signal.throwIfAborted();
                const gates = ckdGates(config.auth.network);
                if (gates.current?.gateAccountId !== config.gateAccountId) throw new Error('ckd_gate_not_current');
                setRetired(gates.retired);
                const result = await signInWithCkd({ ...context, config: auth, gateAccountId: config.gateAccountId,
                    submit: relayerSubmitter(client, { inviteCode: options.inviteCode, onInvite: setInvite }) });
                return { ...result, viewerOnly: false, gateKeys: [{ gateAccountId: result.gateAccountId, ckdKey: result.ckdKey }] };
            } finally {
                if (!popup.closed && current === generation.current) popup.close();
            }
        };
        const login = config.privateLoginFingerprint
            ? privateSignIn({ ...context, ...options, config, client, deviceKeyHash, signal: controller.signal,
                onInvite: setInvite, expectedKey: previous?.ckdKey })
            : classicLogin();
        void login.then((result) => {
            if (current === generation.current) {
                setForceLogin(false);
                setSession({
                    status: 'signed_in', accountId: result.accountId, publicKey: result.publicKey, ckdKey: result.ckdKey, deviceSession: result.deviceSession,
                    viewerOnly: result.viewerOnly, gateKeys: result.gateKeys,
                });
            }
        }, (error: unknown) => {
            if (current === generation.current) failed(errorCode(error));
        });
    }, [config, session]);

    const unlockGate = useCallback((gateAccountId: string) => {
        if (!config || config.direct || !config.auth.provider || session.status !== 'signed_in') return;
        const auth = config.auth;
        if (!canUnlock(retired, session.gateKeys, gateAccountId)) return;
        const popup = window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!popup) {
            setUnlocking((value) => ({ ...value, [gateAccountId]: { state: 'error', error: 'popup_blocked' } }));
            return;
        }
        const current = generation.current;
        const accountId = session.accountId;
        setUnlocking((value) => ({ ...value, [gateAccountId]: { state: 'signing_in' } }));
        void import('@/lib/near-auth/ckd-sign-in').then(({ signInWithCkd }) => {
            if (current !== generation.current) throw new Error('near_auth_login_cancelled');
            return signInWithCkd({
                config: auth, gateAccountId, popup, redirectUri: window.location.origin, view,
                submit: relayerSubmitter(createRelayerClient({ relayerUrl: config.relayerUrl }), {}),
            });
        }).then((result) => {
            if (current !== generation.current) return;
            // The extra sign-in must be the same person: a different account never joins this session.
            if (result.accountId !== accountId) {
                setUnlocking((value) => ({ ...value, [gateAccountId]: { state: 'error', error: 'ckd_account_changed' } }));
                return;
            }
            setSession((value) => value.status === 'signed_in' && value.accountId === accountId
                ? { ...value, gateKeys: addGateKey(value.gateKeys, accountId, result) }
                : value);
            setUnlocking((value) => {
                const next = { ...value };
                delete next[gateAccountId];
                return next;
            });
        }, (error: unknown) => {
            if (current === generation.current) {
                if (!popup.closed) popup.close();
                setUnlocking((value) => ({ ...value, [gateAccountId]: { state: 'error', error: errorCode(error) } }));
            }
        });
    }, [config, session, retired]);

    const signOut = useCallback(() => {
        generation.current += 1;
        activeLogin.current?.abort();
        removingSelf.current = null;
        if (config?.direct) {
            disconnectWallet();
            if (session.status === 'signed_in' && session.deviceSession) endSession(session.deviceSession);
        } else setForceLogin(true);
        setSession({ status: 'signed_out' });
        setInvite(null);
        setUnlocking({});
    }, [config, session, disconnectWallet, endSession]);

    const deviceRemoved = useCallback((partial = false) => {
        if (removingSelf.current) {
            removingSelf.current.revoked = true;
            return;
        }
        signOut();
        setSession({ status: 'error', error: partial ? 'device_removal_partial' : 'device_session_revoked' });
    }, [signOut]);

    // A self-removal signs one request per ticket. Finish the batch before dropping the keys.
    const beginSelfRemoval = useCallback(() => {
        const batch = { revoked: false };
        removingSelf.current = batch;
        return (removed: boolean, partial: boolean) => {
            if (removingSelf.current !== batch) return;
            removingSelf.current = null;
            if (batch.revoked || removed) deviceRemoved(partial);
        };
    }, [deviceRemoved]);

    // The provider spans Discover, Studio and checkout as well as the ticket library.
    useEffect(() => {
        if (!config || session.status !== 'signed_in' || !session.deviceSession) return;
        const controller = new AbortController();
        let busy = false;
        const check = async () => {
            if (busy || document.hidden) return;
            busy = true;
            try {
                const response = await fetch(config.relayerUrl + '/v1/devices/session', {
                    method: 'POST', credentials: 'omit', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ device_session: session.deviceSession }),
                    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
                });
                if (response.status === 401 && (await response.json()).error === 'device_session_revoked'
                    && !controller.signal.aborted) return deviceRemoved();
                if (session.studio && !controller.signal.aborted) {
                    const creator = await view(config.marketContractId, 'resolve_studio_creator',
                        { creator_public_key: session.studio.publicKey });
                    if (creator !== session.studio.creatorId && !controller.signal.aborted) {
                        signOut();
                        setSession({ status: 'error', error: 'studio_browser_replaced' });
                    }
                }
            } catch {
                // The relayer checks each link independently. A lost status read does not prove removal.
            } finally {
                busy = false;
            }
        };
        // Leave room for three browsers and resume events under the per-IP read limit.
        const timer = setInterval(check, 30_000);
        window.addEventListener('pageshow', check);
        window.addEventListener('online', check);
        document.addEventListener('visibilitychange', check);
        return () => {
            controller.abort();
            clearInterval(timer);
            window.removeEventListener('pageshow', check);
            window.removeEventListener('online', check);
            document.removeEventListener('visibilitychange', check);
        };
    }, [config, session, deviceRemoved, signOut]);

    const pendingGates = useMemo<PendingGate[]>(() => {
        return session.status === 'signed_in' ? pendingGatesOf(retired, session.gateKeys, unlocking) : [];
    }, [retired, session, unlocking]);

    if (!config) return null;
    return <Context.Provider value={{ config, session, invite, view, pendingGates, signIn, completeDirect, connectWallet, disconnectWallet, unlockGate, signOut, deviceRemoved, beginSelfRemoval }}>{children}</Context.Provider>;
}

export function useNearAuthV2(): V2AuthContext {
    const value = useContext(Context);
    if (!value) throw new Error('near_auth_v2_unavailable');
    return value;
}

// A viewer login on the publishing browser may reuse its existing key for playback.
// Never enroll a Studio, move it or elevate the viewer session from Discover.
export function usePlaybackStudio() {
    const auth = useContext(Context);
    const session = auth?.session.status === 'signed_in' && auth.config.direct ? auth.session : null;
    const direct = session?.direct;
    const current = session?.studio;
    const lookup = direct && !current && !session?.studioRecovery ? direct : undefined;
    const config = auth?.config;
    const deviceSession = session?.deviceSession;
    const [found, setFound] = useState<{ loginId: string; studio?: StudioKey } | null>(null);
    useEffect(() => {
        if (!lookup || !config || !deviceSession) return;
        const controller = new AbortController();
        const { signal } = controller;
        async function existingKey(config: V2Config, userId: string, deviceSession: string) {
            if (config.direct?.recoveryEnabled) {
                const { openStudio } = await import('@/lib/v2/studio-recovery');
                return (await openStudio({ config, userId, deviceSession, view, signal }, 'playback')).studio;
            }
            const { studioKeyAt } = await import('@/lib/v2/direct-studio');
            return studioKeyAt(config, userId, undefined, 0, false);
        }
        void existingKey(config, lookup.userId, deviceSession).catch(() => null).then(studio => {
            if (!signal.aborted) setFound({ loginId: lookup.loginId, studio: studio ?? undefined });
        });
        return () => {
            controller.abort();
            setFound(null);
        };
    }, [config, lookup, deviceSession]);
    if (!direct || !deviceSession) return { studio: undefined, checking: false };
    if (current) {
        const matches = session.accountId === current.creatorId && session.publicKey === current.publicKey;
        return { studio: matches ? current : undefined, checking: false };
    }
    if (!lookup) return { studio: undefined, checking: false };
    return found?.loginId === lookup.loginId ? { studio: found.studio, checking: false } : { studio: undefined, checking: true };
}
