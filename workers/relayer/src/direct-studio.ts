import { ed25519 } from '@noble/curves/ed25519.js';
import { baseDecode, baseEncode } from 'near-api-js';
import { studioCreator, studioMessage, studioSignature, STUDIO_DOMAIN } from '../../../protocol/youtick-market-v2/direct-studio';
import { isStreamPublication } from '../../../protocol/paid-media-v1/stream';
import { isCanonicalEd25519 } from './market';
import type { NearClient } from './near';

export type StudioAction = 'register' | 'activate' | 'enroll' | 'enroll-google' | 'recover';
const enrollmentFields = 'creator_public_key,expires_at_ms,recovery_public_key,recovery_signature,signature';
const fields = {
    register: 'creator_public_key,signature',
    activate: 'creator_public_key,expires_at_ms,job_id,new_public_key,signature',
    enroll: enrollmentFields,
    'enroll-google': enrollmentFields,
    recover: 'creator_id,epoch,expires_at_ms,new_public_key,new_signature,signature',
};
const hex64 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function validKey(value: unknown): value is string {
    if (typeof value !== 'string' || value.length > 52 || !isCanonicalEd25519(value)) return false;
    try {
        const point = ed25519.Point.fromBytes(baseDecode(value.slice(8)), false);
        return !point.isSmallOrder() && point.isTorsionFree();
    } catch { return false; }
}

async function verify(publicKey: string, signature: string, message: string) {
    if (!await studioSignature({ publicKey, signature, message, decode: baseDecode, encode: baseEncode })) {
        throw new Error('invalid_token');
    }
}

// Final state is authoritative even if recovery sponsorship is later switched off.
async function resolveStudioCreator(market: string, near: NearClient, creator_public_key: string) {
    const creator = await near.view<unknown>(market, 'resolve_studio_creator', { creator_public_key });
    if (creator === null) throw new Error('identity_conflict');
    if (!hex64(creator)) throw new Error('rpc_unavailable');
    return creator;
}

export async function checkStudioRequest(market: string, near: NearClient, request: Record<string, unknown>,
    sessionHash: string, action: StudioAction, now: number, owner?: string) {
    if (!request || Object.keys(request).sort().join(',') !== fields[action]
        || Object.entries(request).some(([k, v]) => k !== 'epoch' && typeof v !== 'string')) throw new Error('invalid_request');
    const { creator_public_key, signature, job_id, new_public_key, expires_at_ms, creator_id, recovery_public_key,
        recovery_signature, new_signature } = request as Record<string, string>;
    const epoch = request.epoch;
    if (action !== 'register') {
        const expiry = Number(expires_at_ms);
        if (!/^[1-9]\d{0,15}$/.test(expires_at_ms) || !Number.isSafeInteger(expiry)) throw new Error('invalid_request');
        if (expiry <= now + 30_000 || expiry > now + (action === 'activate' ? 86_400_000 : 300_000)) {
            throw new Error('signature_expired');
        }
    }
    if (action === 'recover') {
        if (!hex64(creator_id) || !validKey(new_public_key) || typeof epoch !== 'number' || !Number.isInteger(epoch)
            || epoch < 0 || epoch >= 32) throw new Error('invalid_request');
        if (owner !== creator_id) throw new Error('identity_conflict');
        const record = await near.view<Record<string, unknown> | null>(market, 'get_studio_authority', { creator_id });
        if (!record || epoch !== record.epoch || !validKey(record.creator_public_key) || !validKey(record.recovery_public_key)
            || new Set([record.creator_public_key, record.recovery_public_key, new_public_key]).size !== 3) {
            throw new Error('identity_conflict');
        }
        const message = [STUDIO_DOMAIN, 'testnet', market, 'recover_studio', creator_id, String(epoch),
            record.creator_public_key, new_public_key, expires_at_ms].join('\n');
        await verify(record.recovery_public_key, signature, message);
        await verify(new_public_key, new_signature, message);
        const governance = await near.view<{ new_purchases_paused: boolean } | null>(market, 'get_governance_state', {});
        if (governance?.new_purchases_paused !== false || await near.view(market, 'is_studio_key_available', { public_key: new_public_key }) !== true) {
            throw new Error('identity_conflict');
        }
        const checkCurrent = async () => {
            const latest = await near.view<Record<string, unknown> | null>(market, 'get_studio_authority', { creator_id });
            if (!latest || latest.epoch !== epoch || record.creator_public_key !== latest.creator_public_key
                || record.recovery_public_key !== latest.recovery_public_key) throw new Error('identity_conflict');
        };
        return { method: 'recover_studio' as const, creator: creator_id, checkCurrent,
            args: { creator_id, epoch, new_public_key, expires_at_ms, signature, new_signature } };
    }

    if (!validKey(creator_public_key)) throw new Error('invalid_request');
    const creator = await resolveStudioCreator(market, near, creator_public_key);
    if (action === 'register') {
        await verify(creator_public_key, signature, studioMessage('testnet', market, 'register', creator, sessionHash));
        // Recovery only changes signing authority, never the off-chain account mapping.
        if (!owner && await studioCreator(creator_public_key) !== creator) throw new Error('identity_conflict');
        return { method: 'register' as const, creator };
    }
    if (creator !== owner) throw new Error('identity_conflict');
    if (action === 'enroll' || action === 'enroll-google') {
        const method: 'enroll_studio_recovery' | 'enroll_google_studio' = action === 'enroll' ? 'enroll_studio_recovery' : 'enroll_google_studio';
        if (!validKey(recovery_public_key) || creator_public_key === recovery_public_key) throw new Error('invalid_request');
        const message = [STUDIO_DOMAIN, 'testnet', market, method, creator,
            creator_public_key, recovery_public_key, expires_at_ms].join('\n');
        await verify(creator_public_key, signature, message);
        await verify(recovery_public_key, recovery_signature, message);
        if (await studioCreator(creator_public_key) !== creator
            || await near.view(market, 'get_studio_authority', { creator_id: creator }) !== null
            || await near.view(market, 'can_enroll_studio_recovery', { creator_id: creator }) !== true
            || await near.view(market, 'is_studio_key_available', { public_key: recovery_public_key }) !== true) {
            throw new Error('identity_conflict');
        }
        const checkCurrent = async () => {
            if (await near.view(market, 'can_enroll_studio_recovery', { creator_id: creator }) !== true) {
                throw new Error('identity_conflict');
            }
        };
        return { method, creator, checkCurrent,
            args: { creator_public_key, recovery_public_key, expires_at_ms, signature, recovery_signature } };
    }
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(job_id) || !validKey(new_public_key) || new_public_key === creator_public_key) {
        throw new Error('invalid_request');
    }
    const job = await near.view<Record<string, unknown> | null>(market, 'get_media_job', { job_id });
    const reference = job?.fee_asset === 'USDC' && job.fee_quote_hash === null ? 'USDC'
        : job?.fee_asset === 'CARD_USD' && typeof job.fee_quote_hash === 'string' && /^[a-f0-9]{64}$/.test(job.fee_quote_hash)
            ? job.fee_quote_hash : null;
    if (!reference || !job || job.creator_id !== creator || job.job_id !== job_id || job.status !== 'Authorized'
        || typeof job.upload_public_key !== 'string' || (job.upload_public_key && !isCanonicalEd25519(job.upload_public_key))
        || typeof job.upload_key_expires_at_ms !== 'string' || !/^\d{1,16}$/.test(job.upload_key_expires_at_ms)
        || Number(expires_at_ms) <= Number(job.upload_key_expires_at_ms) || job.upload_public_key === new_public_key
        || !isStreamPublication(job)) throw new Error('job_conflict');
    const message = [STUDIO_DOMAIN, 'testnet', market, 'activate_card_upload', creator, job_id, reference,
        job.upload_public_key, new_public_key, expires_at_ms].join('\n');
    await verify(creator_public_key, signature, message);
    if (await near.view(market, 'is_direct_studio_job', { job_id }) !== true) throw new Error('job_conflict');
    const checkCurrent = async () => {
        if (await resolveStudioCreator(market, near, creator_public_key) !== creator) throw new Error('identity_conflict');
    };
    return { method: 'activate_card_upload' as const, creator, checkCurrent,
        args: { job_id, creator_public_key, new_public_key, expires_at_ms, signature } };
}
