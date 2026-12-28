// A single Durable Object owns all payment keys. One alarm selects a disjoint set
// of orders for each key, so webhooks never start independent signing loops.
import { runCardOperator, nearSigner } from './card-operator';
import { cardConfig, paymentConfig, type Env } from './env';
import { expiredWithoutTicket, rpcView } from './market';

const RETRY_MS = 30_000;
const DRAIN_MS = 1_000;
export const CARD_OPERATOR_NAME = 'card-operator';

export class CardOperator {
    constructor(private readonly state: DurableObjectState, private readonly env: Env) {}

    async fetch(): Promise<Response> {
        if ((await this.state.storage.getAlarm()) === null) await this.state.storage.setAlarm(Date.now());
        return new Response(null, { status: 202 });
    }

    async alarm(): Promise<void> {
        const config = paymentConfig(this.env);
        const card = cardConfig(this.env);
        if (!config || !card || !this.env.REFUNDS) return;
        const common = { rpcUrl: config.rpcUrl, operatorId: card.operatorId, contractId: config.marketContractId,
            storage: this.state.storage };
        const { sign, txStatus } = nearSigner({ ...common, privateKey: card.operatorPrivateKey });
        const ticketSigners = card.ticketPrivateKeys.map(privateKey => nearSigner({ ...common, privateKey, ticketOnly: true }).sign);
        // Orders with an unknown outcome are not counted here; the cron (every 5 minutes) re-reads them.
        const { waiting, drain } = await runCardOperator({
            db: this.env.REFUNDS, view: rpcView(config.rpcUrl), contractId: config.marketContractId, now: Date.now, sign, txStatus, ticketSigners,
            expiredWithoutTicket: (id, expiry) => expiredWithoutTicket(config.rpcUrl, config.marketContractId, id, expiry),
        });
        if (waiting > 0) await this.state.storage.setAlarm(Date.now() + (drain ? DRAIN_MS : RETRY_MS));
    }
}

export async function wakeCardOperator(env: Env): Promise<void> {
    if (!env.CARD_OPERATOR) return;
    await env.CARD_OPERATOR.get(env.CARD_OPERATOR.idFromName(CARD_OPERATOR_NAME)).fetch('https://card-operator/run', { method: 'POST' });
}
