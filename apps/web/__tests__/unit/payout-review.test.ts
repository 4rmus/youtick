import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { v2Config, type V2Config } from '@/lib/v2/config';
import { beginPayoutReview, type PayoutAction } from '@/lib/v2/payout-review';
import { passkeyAssertion } from '@/lib/v2/direct-login';

vi.mock('@/lib/v2/config', () => ({ v2Config: vi.fn() }));
vi.mock('@/lib/v2/direct-login', async original => ({
    ...await original<typeof import('@/lib/v2/direct-login')>(),
    passkeyAssertion: vi.fn(async () => ({ type: 'public-key' })),
}));

const client = '123-review.apps.googleusercontent.com';
const config: V2Config = {
    auth: { network: 'testnet' }, marketContractId: 'market.testnet', gateAccountId: 'private:v1',
    direct: { googleClientId: client, walletEnabled: false, cardPayoutsEnabled: true },
    bridgeUrl: 'https://bridge.test', relayerUrl: 'https://relay.test', paymentServiceUrl: 'https://pay.test',
};
const challenge = { market: config.marketContractId, challenge: 'a'.repeat(43), verifier: 'b'.repeat(43) };
const list: PayoutAction = { kind: 'list' };
const approval: PayoutAction = { kind: 'approve', creator: 'a'.repeat(64), beneficiary_ref: '1'.repeat(32),
    currency: 'USD', amount_minor: 129, approval_id: 'f'.repeat(32), confirmed: true };
const empty = { accounts: [], history: [], next: null, moreHistory: false };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = (change: object = {}) => [encode({ alg: 'RS256' }), encode({ iss: 'https://accounts.google.com', aud: client,
    exp: Math.floor(Date.now() / 1000) + 300, nonce: challenge.challenge, ...change }), 'fixture'].join('.');

function fixture(reply: object = empty, first: object = challenge) {
    const controller = new AbortController();
    const sent: { action: PayoutAction; after: string; historyPage: number; step: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        expect(url).toBe('https://pay.test/v1/payout-review');
        expect(init.credentials === 'omit' && init.cache === 'no-store' && init.redirect === 'error').toBe(true);
        const { action, after, historyPage, step, ...proof } = JSON.parse(String(init.body));
        sent.push({ action, after, historyPage, step });
        if (step === 'challenge') {
            expect(Object.keys(proof)).toHaveLength(0);
            return Response.json(first);
        }
        expect(proof.challenge === challenge.challenge && proof.verifier === challenge.verifier
            && !!proof.id_token && proof.credential?.type === 'public-key').toBe(true);
        return Response.json(reply);
    });
    const start = (action: PayoutAction = list) => beginPayoutReview(action, 'd'.repeat(64), 3, controller.signal);
    return { start, controller, sent };
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(v2Config).mockReturnValue(config);
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('requires the enabled direct testnet profile and a scoped challenge before prompting', async () => {
    const { sent, start } = fixture();
    for (const change of [{ direct: undefined }, { direct: { ...config.direct!, cardPayoutsEnabled: false } },
        { marketContractId: 'market.near' }, { paymentServiceUrl: null }]) {
        vi.mocked(v2Config).mockReturnValue({ ...config, ...change });
        await expect(start()).rejects.toThrow('unavailable');
    }
    expect(sent).toHaveLength(0);
    vi.mocked(v2Config).mockReturnValue(config);
    for (const change of [{ market: 'other.testnet' }, { account: 'not-allowed' }, { verifier: challenge.challenge }, { challenge: 'bad' }]) {
        await expect(fixture(empty, { ...challenge, ...change }).start()).rejects.toThrow();
    }
});

it('refuses missing, stale and mismatched Google responses before invoking a passkey', async () => {
    const { sent, start } = fixture();
    const prompt = await start();
    await expect(prompt.finish(vi.fn())).rejects.toThrow('review_401');
    for (const change of [{ nonce: 'wrong' }, { iss: 'https://example.test' }, { aud: 'other' }, { azp: 'other' }, { exp: 1 }]) {
        expect(() => prompt.google(token(change))).toThrow();
    }
    expect(sent).toHaveLength(1);
    expect(passkeyAssertion).not.toHaveBeenCalled();
});

it('binds both factors to the original amount, beneficiary and cursors and only submits once', async () => {
    const { sent, start } = fixture({ ...empty, outcome: 'applied' });
    const mutable = { ...approval };
    const prompt = await start(mutable);
    mutable.amount_minor = 900;
    mutable.beneficiary_ref = '2'.repeat(32);
    prompt.google(token());
    expect(() => prompt.google(token())).toThrow('review_401');
    const submit = vi.fn();
    const done = prompt.finish(submit);
    await expect(prompt.finish(submit)).rejects.toThrow('review_401');
    await expect(done).resolves.toMatchObject({ outcome: 'applied' });
    expect(submit).toHaveBeenCalledOnce();
    expect(sent).toEqual(['challenge', 'verify'].map(step => ({ step, action: approval, after: 'd'.repeat(64), historyPage: 3 })));
});

it('expires both factors and discards a late passkey after lock without submitting', async () => {
    const { sent, start, controller } = fixture();
    const expired = await start();
    expired.google(token());
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expired.expires);
    await expect(expired.finish(vi.fn())).rejects.toThrow('review_401');
    clock.mockRestore();
    const prompt = await start();
    prompt.google(token());
    const submit = vi.fn();
    const pending = prompt.finish(submit);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(submit).not.toHaveBeenCalled();
    expect(sent.map(item => item.step)).toEqual(['challenge', 'challenge']);
});

it('stops on inconsistent request records and never resends after a committed but unrefreshed receipt', async () => {
    const account = { creator: approval.creator, currency: 'USD', pending: 0, payable: 400, paid: 0, offset: 0, review: false,
        approval: { approval_id: approval.approval_id, approved_at_ms: 1000, amount_minor: 129 },
        request: { request_id: approval.approval_id, requested_at_ms: 500, amount_minor: 100, beneficiary_ref: approval.beneficiary_ref } };
    const mismatch = await fixture({ ...empty, accounts: [account] }).start();
    mismatch.google(token());
    await expect(mismatch.finish(vi.fn())).rejects.toThrow('unknown');
    const { sent, start } = fixture({ outcome: 'applied', refreshRequired: true });
    const prompt = await start({ kind: 'record', creator: approval.creator, currency: 'USD', amount_minor: 129,
        paid_at_ms: 1500, receipt_ref: 'fixture', confirmed: true, approval_id: approval.approval_id });
    prompt.google(token());
    await expect(prompt.finish(vi.fn())).rejects.toThrow('refresh');
    await expect(prompt.finish(vi.fn())).rejects.toThrow('review_401');
    expect(sent).toHaveLength(2);
});
