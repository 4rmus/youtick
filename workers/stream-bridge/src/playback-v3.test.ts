import { KeyPair } from 'near-api-js';
import { describe, expect, it, vi } from 'vitest';
import vectors from '../../../protocol/youtick-market-v2/golden-vectors.json';
import { base58Decode } from './base58';
import handler, { type Env } from './index';
import { canonicalPlaybackV3Message, decideTicketPlayback, parsePlaybackV3Body } from './playback-v3';

import { createStreamKeys, rpcValue, streamBackend, streamEnv, CONTRACT_ID as MARKET_ID, ORIGIN } from './stream-test-harness';
import { STREAM_TEST_VALUES } from './stream-test-fixtures';
import { STREAM_PROFILE_HASH } from './media-provider';
const PLAYBACK_ID = STREAM_TEST_VALUES.UID;
const TICKET_ID = 'a'.repeat(64);

function base64(value: Uint8Array): string {
    return btoa(String.fromCharCode(...value));
}

describe('playback v3 protocol', () => {
    const vector = vectors.playback_request;
    const issuedAtMs = Number(vectors.fixture.issued_at_ms);
    const binding = {
        network: vector.input.network,
        contractId: vector.input.contract_id,
        origins: new Set([vector.input.origin]),
        nowMs: issuedAtMs,
    };

    it('accepts the protocol golden vector byte for byte', async () => {
        const input = parsePlaybackV3Body({ request: vector.input, signature: vector.signature }, binding);
        expect(canonicalPlaybackV3Message(input.request)).toBe(vector.message);
        const key = await crypto.subtle.importKey(
            'raw', base58Decode(vector.input.session_public_key), 'Ed25519', false, ['verify'],
        );
        const signature = Uint8Array.from(atob(vector.signature), (char) => char.charCodeAt(0));
        expect(await crypto.subtle.verify('Ed25519', key, signature, new TextEncoder().encode(vector.message))).toBe(true);
    });

    it('rejects unknown fields, foreign bindings, origins and expiry windows', () => {
        const body = { request: vector.input, signature: vector.signature };
        const cases: [unknown, Partial<typeof binding>, string][] = [
            [{ ...body, extra: 1 }, {}, 'invalid_playback_v3_request'],
            [{ request: { ...vector.input, account_id: 'x' }, signature: vector.signature }, {}, 'invalid_playback_v3_request'],
            [body, { network: 'mainnet' }, 'deployment_binding_mismatch'],
            [body, { contractId: 'market-v2.other.testnet' }, 'deployment_binding_mismatch'],
            [body, { origins: new Set(['https://evil.example']) }, 'origin_denied'],
            [body, { nowMs: Number(vector.input.expires_at_ms) }, 'control_request_expired'],
            [body, { nowMs: issuedAtMs - 5 * 60 * 1000 }, 'invalid_playback_v3_request'],
            [{ request: { ...vector.input, device_nonce: 'A'.repeat(32) }, signature: vector.signature }, {}, 'invalid_playback_v3_request'],
        ];
        for (const [value, override, code] of cases) {
            expect(() => parsePlaybackV3Body(value, { ...binding, ...override })).toThrow(code);
        }
    });

    it('decides from ticket status, publication availability and the listed device', () => {
        const request = { ...vector.input };
        const device = { session_public_key: request.session_public_key, expires_at_ms: String(issuedAtMs + 1_000_000) };
        const ticket = (status: string, devices = [device]) => ({
            ticket_id: request.ticket_id, publication_id: 'job-001', status, devices,
        });
        const publication = (availability = 'ACTIVE') => ({ publication_id: 'job-001', availability, playback_id: PLAYBACK_ID });
        expect(decideTicketPlayback(ticket('purchased'), publication(), request, issuedAtMs).kind).toBe('watch');
        expect(decideTicketPlayback(ticket('watched'), publication('SALES_SUSPENDED'), request, issuedAtMs).kind).toBe('play');
        expect(decideTicketPlayback(ticket('watched_in_escrow'), publication(), request, issuedAtMs).kind).toBe('play');
        expect(decideTicketPlayback(ticket('released'), publication(), request, issuedAtMs).kind).toBe('play');
        for (const [ticketValue, publicationValue] of [
            [null, publication()],
            [ticket('refunded'), publication()],
            [ticket('voided'), publication()],
            [ticket('watched'), publication('TAKEDOWN')],
            [ticket('watched', []), publication()],
            [ticket('watched', [{ ...device, expires_at_ms: String(issuedAtMs) }]), publication()],
            [ticket('watched', [{ ...device, session_public_key: 'ed25519:other' }]), publication()],
            [ticket('watched'), { ...publication(), publication_id: 'job-002' }],
        ]) {
            expect(() => decideTicketPlayback(ticketValue, publicationValue, request, issuedAtMs)).toThrow('playback_denied');
        }
    });
});

let version = 0;

async function setup(input: {
    status: string;
    availability?: string;
    markWatched?: Response;
    flags?: Partial<Env>;
    profileId?: string;
    unavailableReads?: number;
    firstResponse?: () => Response;
    publicationDown?: boolean;
    voidOnRetry?: boolean;
    change?: 'voided' | 'refunded' | 'removed' | 'takedown' | 'purchased';
}) {
    const keys = await createStreamKeys();
    const device = KeyPair.fromRandom('ed25519');
    const session = device.getPublicKey().toString();
    const markWatched = vi.fn(async (_request: Request) => input.markWatched ?? Response.json({ accepted: true, watched: true }));
    version += 1;
    const env = streamEnv(keys, {
        CF_VERSION_METADATA: { id: `worker-version-v3-${version}`, tag: 'test', timestamp: '2026-10-07T00:00:00.000Z' },
        STREAM_CONTROL: {
            idFromName: () => 'operator-id',
            get: () => ({ fetch: markWatched }),
        } as unknown as DurableObjectNamespace,
        ...input.flags,
    });
    const views: string[] = [];
    const backend = await streamBackend(keys);
    backend.state.rpc = rpc => {
        views.push(String(rpc.params.method_name ?? ''));
        if (views.length === 1 && input.firstResponse) return input.firstResponse();
        if (views.length <= (input.unavailableReads ?? 0)
            || (input.publicationDown && rpc.params.method_name === 'get_publication')) {
            return Response.json({ error: { name: 'INTERNAL_ERROR' } });
        }
        const change = views.length > 2 ? input.change : undefined;
        const status = markWatched.mock.calls.length ? 'watched' : input.status;
        const value = rpc.params.method_name === 'get_ticket'
            ? {
                ticket_id: TICKET_ID, publication_id: 'job-001', status: input.voidOnRetry && views.length > 1 ? 'voided'
                    : change === 'voided' || change === 'refunded' || change === 'purchased' ? change : status,
                devices: change === 'removed' ? [] : [{ session_public_key: session, expires_at_ms: String(Date.now() + 86_400_000) }],
            }
            : {
                publication_id: 'job-001', availability: change === 'takedown' ? 'TAKEDOWN' : input.availability ?? 'ACTIVE', playback_id: PLAYBACK_ID,
                profile_id: input.profileId ?? 'paid-media-v1', profile_config_sha256: STREAM_PROFILE_HASH,
            };
        return rpcValue(value);
    };
    vi.stubGlobal('fetch', backend.fetch);
    const request = {
        network: 'testnet',
        contract_id: MARKET_ID,
        ticket_id: TICKET_ID,
        session_public_key: session,
        origin: ORIGIN,
        device_nonce: '0123456789abcdef0123456789abcdef',
        expires_at_ms: String(Date.now() + 60_000),
    };
    const signature = base64(device.sign(new TextEncoder().encode(canonicalPlaybackV3Message(request))).signature);
    const call = (body: unknown = { request, signature }) => handler.fetch(new Request('https://bridge.test/v3/playback-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify(body),
    }), env);
    return { call, markWatched, views, request, signature };
}

describe('/v3/playback-tokens', () => {
    it('rejects a voided or refunded ticket without depending on the publication RPC', async () => {
        for (const status of ['voided', 'refunded']) {
            const denied = await setup({ status, publicationDown: true });
            const response = await denied.call();
            expect(response.status).toBe(403);
            expect(await response.json()).toEqual({ error: 'playback_denied' });
            expect(denied.views).toEqual(['get_ticket']);
            expect(denied.markWatched).not.toHaveBeenCalled();
        }
    });

    it('stops on a long rate limit without spending the first watch', async () => {
        const run = await setup({ status: 'purchased', firstResponse: () =>
            new Response(null, { status: 429, headers: { 'Retry-After': '60' } }) });
        expect((await run.call()).status).toBe(503);
        expect(run.views).toEqual(['get_ticket']);
        expect(run.markWatched).not.toHaveBeenCalled();
    });

    it('recovers one transient authorization read without repeating the first watch', async () => {
        const recovered = await setup({ status: 'purchased', unavailableReads: 1 });
        expect((await recovered.call()).status).toBe(200);
        expect(recovered.views).toEqual(['get_ticket', 'get_ticket', 'get_publication', 'get_ticket', 'get_publication']);
        expect(recovered.markWatched).toHaveBeenCalledTimes(1);
        const revoked = await setup({ status: 'voided', unavailableReads: 1 });
        expect((await revoked.call()).status).toBe(403);
        expect(revoked.views).toEqual(['get_ticket', 'get_ticket']);
    });

    it('checks a fresh final ticket after a failed pinned publication read', async () => {
        const cancelled = await setup({ status: 'purchased', publicationDown: true, voidOnRetry: true });
        expect((await cancelled.call()).status).toBe(403);
        expect(cancelled.views).toEqual(['get_ticket', 'get_publication', 'get_ticket']);
        expect(cancelled.markWatched).not.toHaveBeenCalled();
    });

    it('recovers a short outage before the first watch and never replays the watch', async () => {
        const run = await setup({ status: 'purchased', unavailableReads: 2 });
        expect((await run.call()).status).toBe(200);
        expect(run.markWatched).toHaveBeenCalledOnce();
        expect(run.views.slice(0, 4)).toEqual(['get_ticket', 'get_ticket', 'get_ticket', 'get_publication']);
    });

    it.each([
        () => new Response(null, { status: 403 }),
        () => Response.json({ result: { block_hash: '', result: [...Buffer.from('{}')] } }),
        () => Response.json({ result: { block_hash: 'a', result: [256] } }),
        () => Response.json({ error: { name: 'CONTRACT_EXECUTION_ERROR' } }),
    ])('fails closed without retrying a permanent or malformed response', async firstResponse => {
        const run = await setup({ status: 'purchased', firstResponse });
        expect((await run.call()).status).toBe(503);
        expect(run.views).toEqual(['get_ticket']);
        expect(run.markWatched).not.toHaveBeenCalled();
    });

    it('fails closed if the final state remains unavailable', async () => {
        const down = await setup({ status: 'watched', unavailableReads: 5 });
        const response = await down.call();
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'playback_authorization_unavailable' });
        expect(down.views).toEqual(['get_ticket', 'get_ticket', 'get_ticket']);
        expect(down.markWatched).not.toHaveBeenCalled();
    });

    it.each(['voided', 'refunded', 'removed', 'takedown'] as const)('denies access changed during processing: %s', async change => {
        const status = change === 'removed' ? 'watched' : 'purchased';
        const run = await setup({ status, change });
        const response = await run.call();
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'playback_denied' });
        expect(run.markWatched).toHaveBeenCalledTimes(status === 'purchased' ? 1 : 0);
    });

    it('waits for a final watch even after a successful operator response', async () => {
        const run = await setup({ status: 'purchased', change: 'purchased' });
        const response = await run.call();
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'playback_pending' });
        expect(run.markWatched).toHaveBeenCalledOnce();
    });

    it('finalizes mark_watched before the first token and skips it afterwards', async () => {
        const first = await setup({ status: 'purchased' });
        const response = await first.call();
        expect(response.status).toBe(200);
        const body = await response.json() as Record<string, unknown>;
        expect(body.schema).toBe('youtick.livepeer-playback-token.v3');
        expect(body.playback_id).toBe(PLAYBACK_ID);
        expect(typeof body.token).toBe('string');
        expect(first.markWatched).toHaveBeenCalledTimes(1);
        const forwarded = await first.markWatched.mock.calls[0][0].json() as Record<string, unknown>;
        expect(forwarded).toMatchObject({ ticketId: TICKET_ID, idempotencyKey: `${TICKET_ID}:mark-watched` });

        const later = await setup({ status: 'watched' });
        expect((await later.call()).status).toBe(200);
        expect(later.markWatched).not.toHaveBeenCalled();
    });

    it('answers 429 from the account bucket on Market V2 before any settlement', async () => {
        const limit = vi.fn().mockResolvedValue({ success: false });
        const limited = await setup({ status: 'purchased', flags: { PUBLIC_BETA_RATE_LIMITER: { limit } as RateLimit } });
        const response = await limited.call();
        expect(response.status).toBe(429);
        expect(await response.json()).toEqual({ error: 'rate_limited' });
        expect(limit).toHaveBeenCalledWith({ key: expect.stringMatching(/^\/v3\/playback-tokens:/) });
        expect(limited.markWatched).not.toHaveBeenCalled();
    });

    it('issues no token while mark_watched is pending or refused', async () => {
        const pending = await setup({ status: 'purchased', markWatched: Response.json({ accepted: true, watched: false }, { status: 202 }) });
        const pendingResponse = await pending.call();
        expect(pendingResponse.status).toBe(503);
        expect(await pendingResponse.json()).toEqual({ error: 'playback_pending' });

        // Operator internals are not reported to the viewer.
        const internal = await setup({ status: 'purchased', markWatched: Response.json({ error: 'durable_object_record_limit' }, { status: 503 }) });
        const internalResponse = await internal.call();
        expect(internalResponse.status).toBe(503);
        expect(await internalResponse.json()).toEqual({ error: 'playback_pending' });

        const refused = await setup({ status: 'purchased', markWatched: Response.json({ error: 'playback_denied' }, { status: 403 }) });
        const refusedResponse = await refused.call();
        expect(refusedResponse.status).toBe(403);
        expect(await refusedResponse.json()).toEqual({ error: 'playback_denied' });
    });

    it('denies refunded tickets, taken-down publications and bad signatures without settling', async () => {
        for (const input of [{ status: 'refunded' }, { status: 'voided' }, { status: 'watched', availability: 'TAKEDOWN' }]) {
            const denied = await setup(input);
            const response = await denied.call();
            expect(response.status).toBe(403);
            expect(denied.markWatched).not.toHaveBeenCalled();
        }
        const forged = await setup({ status: 'purchased' });
        const response = await forged.call({ request: { ...forged.request, device_nonce: 'f'.repeat(32) }, signature: forged.signature });
        expect(response.status).toBe(403);
        expect(forged.views).toEqual([]);
        expect(forged.markWatched).not.toHaveBeenCalled();
    });


    it('does not settle a ticket for a retired publication id', async () => {
        const run = await setup({ status: 'purchased', profileId: 'paid-media-livepeer-v1' });
        expect((await run.call()).status).toBe(403);
        expect(run.markWatched).not.toHaveBeenCalled();
    });

    it('stays disabled without the V2 protocol and the v3 flag', async () => {
        for (const flags of [{ MARKET_PROTOCOL: undefined }, { MEDIA_PLAYBACK_V3_ENABLED: 'false' }]) {
            const disabled = await setup({ status: 'purchased', flags });
            const response = await disabled.call();
            expect(response.status).toBe('MARKET_PROTOCOL' in flags ? 404 : 503);
            expect(disabled.markWatched).not.toHaveBeenCalled();
        }
    });
});
