import assert from 'node:assert/strict';
import { KeyPair } from 'near-api-js';
import { vi } from 'vitest';
import * as operator from '../../payment-service/src/card-operator';
import { CardOperator } from '../../payment-service/src/card-operator-object';
import { ticketIdOf } from '../../payment-service/src/card-orders';
import * as market from '../../payment-service/src/market';
import { CONTRACT_ID } from '../src/stream-test-harness';
import { emit, summary } from './measure.mjs';

// Replay the same paid cohort for each control. Only the last run feeds playback.
export async function dispatch(db, tickets, count, start) {
    let clock = start, alarm = null, peak = 0, reads = 0, delay = 0;
    const keys = Array.from({ length: 4 }, () => KeyPair.fromRandom('ed25519').toString());
    const active = new Set();
    const storage = { getAlarm: async () => alarm, setAlarm: async at => { alarm = at; } };
    const env = {
        PAYMENT_SERVICE_ENABLED: 'true', NEAR_NETWORK: 'testnet', VAT_POLICY: 'fixed-testnet',
        VAT_RATE_BPS: '0', VAT_KEY_VERSION: '1', VAT_SIGNER_PRIVATE_KEY: KeyPair.fromRandom('ed25519').toString(),
        MARKET_V2_CONTRACT_ID: CONTRACT_ID, NEAR_RPC_URL: 'https://rpc.invalid',
        CARD_PATH_ENABLED: 'true', REFUNDS: db, CARD_OPERATOR: {}, PAYMENT_OPERATOR_ID: 'card.testnet',
        CARD_REFERENCE_SECRET: 'a'.repeat(64), PAYMENT_OPERATOR_PRIVATE_KEY: keys[0],
    };
    const control = new CardOperator({ storage }, env);
    const time = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const view = vi.spyOn(market, 'rpcView').mockReturnValue(async (_contract, method, args) => {
        assert.equal(method, 'get_ticket');
        reads++;
        return tickets.get(args.ticket_id) ?? null;
    });
    const signer = vi.spyOn(operator, 'nearSigner').mockImplementation(({ privateKey }) => ({
        sign: async (method, args, deposit) => {
            assert.ok(method === 'issue_card_ticket' && deposit === 0n);
            const id = await ticketIdOf(args.ticket_public_key);
            return { hash: id, send: async () => {
                const lane = keys.indexOf(privateKey);
                assert.ok(lane >= 0 && !active.has(lane));
                active.add(lane);
                peak = Math.max(peak, active.size);
                if (delay) await new Promise(resolve => setTimeout(resolve, delay));
                else await new Promise(resolve => setImmediate(resolve));
                active.delete(lane);
                assert.ok(!tickets.has(id));
                tickets.set(id, {
                    ticket_id: id, ticket_public_key: args.ticket_public_key, rail: 'card', status: 'purchased',
                    publication_id: args.publication_id, creator_id: 'creator.testnet', purchased_at_ms: String(clock),
                    gross_usdc_micro: '0', device_epoch: 0, devices: [{ session_public_key: args.device.session_public_key,
                        authorized_at_ms: String(clock), expires_at_ms: String(clock + 86_400_000) }],
                    card: { gross_minor: args.gross_minor, currency: args.currency, payment_reference_hmac: args.payment_reference_hmac },
                });
                return 'success';
            } };
        },
    }));
    const tick = async () => {
        alarm = null;
        await control.alarm();
    };
    async function reset(width, sendDelay = 0) {
        await db.prepare('ROLLBACK TO paid_cohort').run();
        assert.equal(active.size, 0);
        tickets.clear();
        reads = peak = 0;
        clock = start;
        alarm = null;
        delay = sendDelay;
        env.PAYMENT_OPERATOR_PRIVATE_KEY = keys.slice(0, width).join(',');
    }
    async function scheduled(width, fixedInterval = false) {
        await reset(width);
        await control.fetch();
        const checkpoints = [];
        for (let i = 0; alarm !== null && alarm <= start + 480_000; i++) {
            assert.ok(i <= count && (i === 0 || alarm > clock), 'alarm stalled');
            clock = alarm;
            await tick();
            checkpoints.push({ seconds: (clock - start) / 1000, issued: tickets.size, paid: count - tickets.size });
            if (fixedInterval && alarm !== null) alarm = clock + 30_000;
        }
        const totals = await db.prepare(`SELECT COUNT(*) paid,
            COUNT(CASE WHEN last_error='device_signature_expired' THEN 1 END) expiredRowsVisited
            FROM card_orders WHERE status='paid'`).first();
        assert.equal(totals.paid + tickets.size, count);
        assert.ok(checkpoints.length && checkpoints[0].issued > 0);
        emit({ width, fixedInterval, peakSends: peak, rounds: checkpoints.length,
            virtualCardAlarm: checkpoints.filter(point => point.seconds % 30 === 0 || point === checkpoints.at(-1)),
            expiredRowsVisited: totals.expiredRowsVisited });
    }
    async function drain(width, sendDelay) {
        await reset(width, sendDelay);
        const times = [];
        const begin = performance.now();
        let rounds = 0;
        while (tickets.size < count) {
            const before = tickets.size;
            await tick();
            rounds++;
            assert.ok(tickets.size > before, 'no progress issuing tickets');
            for (let i = before; i < tickets.size; i++) times.push(performance.now() - begin);
        }
        const issued = await db.prepare("SELECT COUNT(*) n FROM card_orders WHERE status='issued' AND attempts=1 AND pending_tx_hash IS NULL").first();
        assert.equal(issued.n, count);
        if (sendDelay) assert.equal(peak, Math.min(width, count));
        emit({ stage: 'issue-no-idle', width, sendDelay, issued: issued.n, rounds, peakSends: peak, views: reads, ...summary(times) });
    }
    try {
        await db.prepare('SAVEPOINT paid_cohort').run();
        await scheduled(1);
        await scheduled(4, true);
        await scheduled(4);
        await drain(1, 2);
        await drain(4, 2);
        await drain(4, 0);
        await db.prepare('RELEASE paid_cohort').run();
    } finally {
        signer.mockRestore();
        view.mockRestore();
        time.mockRestore();
    }
}
