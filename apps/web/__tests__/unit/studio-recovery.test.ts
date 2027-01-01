import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyPair, PublicKey } from 'near-api-js';
import type { V2Config } from '@/lib/v2/config';
import type { DeviceKeyBackend } from '@/lib/v2/device-key';
import type { ViewContract } from '@/lib/v2/tickets';
import { loadStudioKey } from '@/lib/v2/direct-studio';
import { openStudio, changeStudioKey, prepareGoogleStudioChange, readStudioAuthority, type StudioAuthority } from '@/lib/v2/studio-recovery';
import { signStudioRecovery } from '@/lib/v2/studio-passkey';

vi.unmock('near-api-js');
vi.mock('@/lib/v2/device-key', () => ({ loadDeviceKey: async () => ({ sessionPublicKey: 'test-device' }) }));
vi.mock('@/lib/v2/studio-passkey', () => ({ signStudioRecovery: vi.fn() }));
const config: V2Config = {
    auth: { network: 'testnet' }, marketContractId: 'market.testnet', gateAccountId: 'private:v1',
    direct: { googleClientId: '123-app.apps.googleusercontent.com', walletEnabled: false, recoveryEnabled: true },
    bridgeUrl: 'https://bridge.test', relayerUrl: 'https://relay.test', paymentServiceUrl: 'https://pay.test',
};
const userId = '2'.repeat(64);
const deviceSession = 'a'.repeat(64);
const bytes = (text: string) => new TextEncoder().encode(text);
const signal = new AbortController().signal;
function store() {
    const pairs = new Map<string, CryptoKeyPair>();
    const backend: DeviceKeyBackend = {
        async get(name) { return pairs.get(name); },
        async put(name, pair) {
            if (pairs.has(name)) throw new DOMException('conflict', 'ConstraintError');
            pairs.set(name, pair);
        },
    };
    return { backend, pairs };
}

beforeEach(() => {
    Object.defineProperty(window, 'location', { value: { origin: 'https://viewer.test' }, configurable: true });
    localStorage.clear();
    vi.resetAllMocks();
});

afterEach(() => vi.unstubAllGlobals());

async function fixture() {
    const owner = store();
    const original = await loadStudioKey(config, userId, owner.backend);
    const creatorId = original.creatorId;
    const recovery = KeyPair.fromRandom('ed25519');
    const publicKey = recovery.getPublicKey().toString();
    const state: { authority: StudioAuthority | null; allowed: boolean; lost: boolean; commit: boolean } =
        { authority: null, allowed: true, lost: false, commit: true };
    const view = (async (_: string, method: string) => {
        if (method === 'get_studio_authority') return state.authority;
        if (method === 'is_google_studio_recovery') return false;
        if (method === 'can_enroll_studio_recovery') return state.allowed && !state.authority;
        throw new Error('unexpected_read');
    }) as ViewContract;
    vi.mocked(signStudioRecovery).mockImplementation(async (_, user, creator, action) => {
        if (user !== userId || creator !== creatorId) throw new Error('account_changed');
        const fields = action.kind === 'enroll'
            ? ['enroll_studio_recovery', creator, action.current, publicKey, action.expires]
            : ['recover_studio', creator, String(action.epoch), action.current, action.next, action.expires];
        const message = ['youtick.studio.v1', 'testnet', config.marketContractId, ...fields].join('\n');
        return { publicKey, message, signature: Buffer.from(recovery.sign(bytes(message)).signature).toString('base64') };
    });
    const posts: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        const route = String(url).split('/').pop()!;
        const body = JSON.parse(String(init?.body));
        if (body.device_session !== deviceSession) throw new Error('missing_session');
        if (route === 'status') return Response.json({ creator_id: creatorId });
        posts.push(route);
        const approval = await vi.mocked(signStudioRecovery).mock.results.at(-1)!.value;
        const key = route === 'enroll' ? body.creator_public_key : body.new_public_key;
        const signature = route === 'enroll' ? body.signature : body.new_signature;
        if (!PublicKey.fromString(key).verify(bytes(approval.message), Buffer.from(signature, 'base64'))) throw new Error('bad_signature');
        if (state.commit) state.authority = { creator_public_key: key, recovery_public_key: publicKey,
            epoch: route === 'enroll' ? 0 : body.epoch + 1 };
        if (state.lost) throw new Error('network_lost');
        return Response.json({ state: 'submitted' });
    });
    const input = { config, userId, deviceSession, view, signal, fetcher, sleep: async () => {}, store: owner.backend };
    return { state, input, owner, original, creatorId, posts, recovery };
}

describe('Studio recovery', () => {
    it('never enrolls a Studio when a viewer checks for playback', async () => {
        const { input } = await fixture();
        const fresh = store();
        input.fetcher.mockResolvedValueOnce(Response.json({ creator_id: null }));
        expect(await openStudio({ ...input, store: fresh.backend }, 'playback')).toEqual({});
        expect(fresh.pairs.size).toBe(0);
    });

    it('never creates another identity when the existing browser key is missing and recovery was not enrolled', async () => {
        const { input, original } = await fixture();
        const fresh = store();
        await expect(openStudio({ ...input, store: fresh.backend })).rejects.toThrow('studio_key_mismatch');
        expect(fresh.pairs.size).toBe(0);
        expect((await openStudio(input)).studio?.creatorId).toBe(original.creatorId);
    });

    it('preserves creator identity, stages a non-extractable key before approval and reconciles a lost reply', async () => {
        const { original, input, creatorId, state, posts } = await fixture();
        await changeStudioKey(input, { kind: 'enroll', studio: original });
        const fresh = store();
        const next = { ...input, store: fresh.backend };
        const pending = (await openStudio(next)).recovery!;
        expect(pending.authority.epoch).toBe(0);
        expect(fresh.pairs.size).toBe(0);
        state.lost = true;
        await changeStudioKey(next, { kind: 'recover', ...pending });
        const restored = (await openStudio(next)).studio!;
        expect(restored.creatorId).toBe(creatorId);
        expect(restored.publicKey).not.toBe(original.publicKey);
        expect(restored.publicKey).toBe(state.authority?.creator_public_key);
        expect((await openStudio(next, 'playback')).studio?.publicKey).toBe(restored.publicKey);
        expect((await openStudio(input, 'playback')).studio).toBeUndefined();
        expect([...fresh.pairs.values()][0].privateKey.extractable).toBe(false);
        expect((await openStudio(input)).studio).toBeUndefined();
        expect(posts).toEqual(['enroll', 'recover']);
    });

    it('never resubmits an uncertain request on reload or reports success before final state', async () => {
        const { original, input, posts, state } = await fixture();
        await changeStudioKey(input, { kind: 'enroll', studio: original });
        const next = { ...input, store: store().backend };
        const pending = (await openStudio(next)).recovery!;
        state.commit = false;
        for (let retry = 0; retry < 2; retry++) {
            await expect(changeStudioKey(next, { kind: 'recover', ...pending })).rejects.toThrow('studio_pending');
        }
        expect(posts).toEqual(['enroll', 'recover']);
        expect((await openStudio(next)).studio).toBeUndefined();
    });

    it('blocks missing authority, unrelated accounts, invalid state and cancelled proofs', async () => {
        const { original, input, posts, state, creatorId } = await fixture();
        state.allowed = false;
        await expect(changeStudioKey(input, { kind: 'enroll', studio: original })).rejects.toThrow();
        state.allowed = true;
        await expect(changeStudioKey({ ...input, userId: 'c'.repeat(64) }, { kind: 'enroll', studio: original })).rejects.toThrow();
        await expect(readStudioAuthority(config, creatorId, (async () => ({ epoch: 2 })) as ViewContract)).rejects.toThrow();
        const cancelled = AbortSignal.abort();
        await expect(changeStudioKey({ ...input, signal: cancelled }, { kind: 'enroll', studio: original })).rejects.toThrow();
        expect(posts).toEqual([]);
    });
});

async function googleFixture() {
    const { input, original, creatorId, state, posts, recovery } = await fixture();
    const scope = { market: config.marketContractId, fingerprint: '9'.repeat(64) };
    const challenge = 'a'.repeat(43);
    const token = (nonce = challenge) => [{ alg: 'RS256' }, { iss: 'https://accounts.google.com',
        aud: config.direct!.googleClientId, nonce, exp: Math.floor(Date.now() / 1000) + 300 }]
        .map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.') + '.fixture';
    vi.stubGlobal('location', new URL(window.location.origin));
    const current = { ...config, privateLoginFingerprint: scope.fingerprint, direct: { ...config.direct!, googleRecoveryEnabled: true } };
    const proof = { owner: creatorId, tamper: false, google: true as unknown, override: {} as Record<string, unknown>, fail: false };
    let intent: Record<string, string> | undefined;
    const seen: string[] = [];
    const publicKey = recovery.getPublicKey().toString();
    const message = () => ['youtick.studio.v1', 'testnet', scope.market, intent!.action, creatorId,
        ...(intent!.action === 'enroll_google_studio'
            ? [original.publicKey, publicKey] : [String(intent!.epoch), intent!.creator_public_key, intent!.new_public_key]),
        intent!.expires_at_ms].join('\n');
    const fetcher: typeof fetch = async (url, init) => {
        const body = JSON.parse(String(init!.body));
        const path = String(url).slice(current.relayerUrl.length);
        seen.push(path);
        if (body.device_session !== deviceSession) throw new Error('wrong_session');
        if (path === '/v1/studio/status') return Response.json({ creator_id: proof.owner });
        if (path === '/v1/identity/challenge') {
            if (body.method !== 'studio-google' || !/^[0-9a-f]{64}$/.test(body.device_key_hash)) throw new Error('invalid_challenge');
            intent = body.intent;
            return Response.json({ ...scope, challenge, verifier: 'b'.repeat(43) });
        }
        if (path === '/v1/identity/finish') {
            if (!body.studio_google || body.challenge !== challenge || body.verifier !== 'b'.repeat(43) || !body.credential) {
                throw new Error('invalid_approval');
            }
            const signed = bytes(proof.tamper ? message() + 'x' : message());
            return Response.json({ ...scope, account_id: userId, creator_id: creatorId, studio_google_verified: true,
                recovery_public_key: publicKey, signature: Buffer.from(recovery.sign(signed).signature).toString('base64'), ...proof.override });
        }
        if (!['/v1/studio/enroll-google', '/v1/studio/recover'].includes(path) || body.credential || body.verifier || body.challenge) {
            throw new Error('unexpected_request');
        }
        posts.push(path);
        const first = path.endsWith('enroll-google');
        const signer = first ? body.creator_public_key : body.new_public_key;
        if (!PublicKey.fromString(signer).verify(bytes(message()), Buffer.from(first ? body.signature : body.new_signature, 'base64'))) {
            throw new Error('bad_signature');
        }
        if (state.commit) state.authority = { creator_public_key: signer, recovery_public_key: publicKey, epoch: first ? 0 : body.epoch + 1 };
        if (proof.fail) throw new Error('uncertain');
        return Response.json({ state: 'submitted' });
    };
    vi.stubGlobal('fetch', fetcher);
    const view = (async (contract: string, method: string, args: Record<string, unknown>) => method === 'is_google_studio_recovery'
        ? proof.google : input.view(contract, method, args)) as ViewContract;
    const access = { ...input, config: current, view, fetcher };
    const begin = () => prepareGoogleStudioChange(access, { kind: 'enroll', studio: original });
    return { access, original, creatorId, state, posts, token, proof, publicKey, seen, begin };
}

describe('Google Studio recovery', () => {
    it('requires a fresh scoped approval without a passkey and accepts a lost response only after final rotation', async () => {
        const { access, creatorId, posts, token, proof, begin, state } = await googleFixture();
        const approval = await begin();
        await approval.finish(token(), signal);
        await expect(approval.finish(token(), signal)).rejects.toThrow('signature_expired');
        const next = { ...access, store: store().backend };
        const pending = (await openStudio(next)).recovery!;
        expect(pending.authority.google).toBe(true);
        await expect(changeStudioKey(next, { kind: 'recover', ...pending })).rejects.toThrow('studio_authority_changed');
        const recovery = await prepareGoogleStudioChange(next, { kind: 'recover', ...pending });
        proof.fail = true;
        await recovery.finish(token(), signal);
        const restored = await openStudio(next);
        expect(restored.studio?.creatorId).toBe(creatorId);
        expect(restored.studio?.publicKey).toBe(state.authority?.creator_public_key);
        expect(state.authority?.epoch).toBe(1);
        expect(posts).toEqual(['/v1/studio/enroll-google', '/v1/studio/recover']);
        expect(signStudioRecovery).not.toHaveBeenCalled();
    });

    it('blocks downgrade of a passkey-protected Studio and fails closed if the method is not confirmed', async () => {
        const { original, creatorId, state, access, publicKey, proof, seen } = await googleFixture();
        state.authority = { creator_public_key: original.publicKey, epoch: 0, recovery_public_key: publicKey };
        proof.google = false;
        const fresh = { ...access, store: store().backend };
        const pending = (await openStudio(fresh)).recovery!;
        await expect(prepareGoogleStudioChange(fresh, { kind: 'recover', ...pending })).rejects.toThrow('studio_authority_changed');
        await expect(prepareGoogleStudioChange(fresh, { kind: 'recover', ...pending, authority: { ...pending.authority, google: true } }))
            .rejects.toThrow('studio_authority_changed');
        proof.google = 'true';
        await expect(readStudioAuthority(access.config, creatorId, access.view)).rejects.toThrow('studio_unavailable');
        expect(seen).not.toContain('/v1/identity/challenge');
    });

    it('never offers a passkey fallback for managed accounts when Google recovery is paused', async () => {
        const { original, state, access, publicKey, seen } = await googleFixture();
        state.authority = { creator_public_key: original.publicKey, epoch: 0, recovery_public_key: publicKey };
        const paused = { ...access, config: { ...access.config, direct: { ...access.config.direct!, googleRecoveryEnabled: false } } };
        expect((await openStudio(paused)).studio?.publicKey).toBe(original.publicKey);
        const fresh = { ...paused, store: store().backend };
        const pending = (await openStudio(fresh)).recovery!;
        expect(pending.authority.google).toBe(true);
        await expect(changeStudioKey(fresh, { kind: 'recover', ...pending })).rejects.toThrow('studio_authority_changed');
        await expect(prepareGoogleStudioChange(fresh, { kind: 'recover', ...pending })).rejects.toThrow('studio_authority_changed');
        expect(seen).not.toContain('/v1/identity/challenge');
    });

    it('does not sign if ownership or enrollment changes while the Google prompt is open', async () => {
        const { original, token, proof, begin, state, posts, creatorId, publicKey } = await googleFixture();
        const sign = vi.spyOn(original, 'sign');
        const staleOwner = await begin();
        proof.owner = '9'.repeat(64);
        await expect(staleOwner.finish(token(), signal)).rejects.toThrow('account_changed');
        proof.owner = creatorId;
        const stalePolicy = await begin();
        state.authority = { creator_public_key: original.publicKey, epoch: 0, recovery_public_key: publicKey };
        proof.google = false;
        await expect(stalePolicy.finish(token(), signal)).rejects.toThrow('studio_authority_changed');
        expect(sign).not.toHaveBeenCalled();
        expect(posts).toEqual([]);
    });

    it('rejects wrong account, creator, token scope, server grant and signature before submitting', async () => {
        const { posts, token, proof, begin, seen } = await googleFixture();
        await expect((await begin()).finish(token('wrong'), signal)).rejects.toThrow('identity_failed');
        await expect((await begin()).finish(token(), AbortSignal.abort())).rejects.toThrow();
        expect(seen).not.toContain('/v1/identity/finish');
        for (const override of [{ account_id: '9'.repeat(64) }, { creator_id: '9'.repeat(64) }, { market: 'other.testnet' },
            { studio_google_verified: false }, { ticket_key: '5'.repeat(64) }, { device_session: deviceSession },
            { recovery_public_key: 'malformed' }]) {
            proof.override = override;
            await expect((await begin()).finish(token(), signal)).rejects.toThrow();
        }
        proof.override = {};
        proof.tamper = true;
        await expect((await begin()).finish(token(), signal)).rejects.toThrow('google_not_verified');
        expect(posts).toEqual([]);
    });

    it('does not treat the wrong recovery policy as a successful enrollment or retry uncertain requests', async () => {
        const { posts, token, proof, begin, state } = await googleFixture();
        proof.google = false;
        await expect((await begin()).finish(token(), signal)).rejects.toThrow('studio_pending');
        state.authority = null;
        await expect(begin()).rejects.toThrow('studio_pending');
        expect(posts).toHaveLength(1);
    });
});
