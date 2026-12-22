'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { hexEncode } from '@/lib/crypto/codec';
import { loadDeviceKey } from '@/lib/v2/device-key';
import { DEVICE_LINK_ENABLED } from '@/lib/v2/devices';
import { getProvider, viewContract } from '@/lib/near';
import { temporaryViewFailure } from '@/lib/near-view';
import { signInWithCkd } from '@/lib/near-auth/ckd-sign-in';
import { ckdGates } from '@/lib/ticket-keys/ckd';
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
    const gates = useMemo(() => (config && !config.privateLoginFingerprint ? ckdGates(config.auth.network) : { current: null, retired: [] }), [config]);

    const signIn = useCallback((options: { inviteCode?: string; creator?: boolean } = {}) => {
        if (!config || session.status === 'signing_in') return;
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
        // Sign-in and purchases use the current gate only; the configured gate must be that one.
        if (!config.privateLoginFingerprint && gates.current?.gateAccountId !== config.gateAccountId) {
            popup.close();
            setSession({ status: 'error', error: 'ckd_gate_not_current' });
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
        const login = config.privateLoginFingerprint
            ? privateSignIn({ ...context, ...options, config, client, deviceKeyHash, signal: controller.signal,
                onInvite: setInvite, expectedKey: previous?.ckdKey })
            : signInWithCkd({ ...context, config: config.auth, gateAccountId: config.gateAccountId,
                submit: relayerSubmitter(client, { inviteCode: options.inviteCode, onInvite: setInvite }) });
        void login.then((result) => {
            if (current === generation.current) {
                setForceLogin(false);
                setSession({
                    status: 'signed_in', accountId: result.accountId, publicKey: result.publicKey, ckdKey: result.ckdKey, deviceSession: result.deviceSession,
                    viewerOnly: 'viewerOnly' in result && result.viewerOnly === true,
                    gateKeys: [{ gateAccountId: result.gateAccountId, ckdKey: result.ckdKey }],
                });
            }
        }, (error: unknown) => {
            if (current === generation.current) failed(errorCode(error));
        });
    }, [config, gates, session]);

    const unlockGate = useCallback((gateAccountId: string) => {
        if (!config || session.status !== 'signed_in') return;
        if (!canUnlock(gates.retired, session.gateKeys, gateAccountId)) return;
        const popup = window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!popup) {
            setUnlocking((value) => ({ ...value, [gateAccountId]: { state: 'error', error: 'popup_blocked' } }));
            return;
        }
        const current = generation.current;
        const accountId = session.accountId;
        setUnlocking((value) => ({ ...value, [gateAccountId]: { state: 'signing_in' } }));
        void signInWithCkd({
            config: config.auth, gateAccountId, popup, redirectUri: window.location.origin, view,
            submit: relayerSubmitter(createRelayerClient({ relayerUrl: config.relayerUrl }), {}),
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
                setUnlocking((value) => ({ ...value, [gateAccountId]: { state: 'error', error: errorCode(error) } }));
            }
        });
    }, [config, gates, session]);

    const signOut = useCallback(() => {
        generation.current += 1;
        activeLogin.current?.abort();
        removingSelf.current = null;
        setForceLogin(true);
        setSession({ status: 'signed_out' });
        setInvite(null);
        setUnlocking({});
    }, []);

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
                    && !controller.signal.aborted) deviceRemoved();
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
    }, [config, session, deviceRemoved]);

    const pendingGates = useMemo<PendingGate[]>(() => {
        return session.status === 'signed_in' ? pendingGatesOf(gates.retired, session.gateKeys, unlocking) : [];
    }, [gates, session, unlocking]);

    if (!config) return null;
    return <Context.Provider value={{ config, session, invite, view, pendingGates, signIn, unlockGate, signOut, deviceRemoved, beginSelfRemoval }}>{children}</Context.Provider>;
}

export function useNearAuthV2(): V2AuthContext {
    const value = useContext(Context);
    if (!value) throw new Error('near_auth_v2_unavailable');
    return value;
}
