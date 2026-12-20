-- A win can close only a matching dispute. Older notices remain unpaired.
ALTER TABLE card_events ADD COLUMN dispute_id TEXT;
ALTER TABLE card_events ADD COLUMN occurred_at_ms INTEGER;

-- One provider statement line per ticket. Never infer a settlement from the age of a sale.
CREATE TABLE card_settlements (
    order_id TEXT PRIMARY KEY REFERENCES card_orders(order_id),
    provider TEXT NOT NULL,
    settlement_ref TEXT NOT NULL,
    provider_payment_id TEXT NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    currency TEXT NOT NULL,
    received_at_ms INTEGER NOT NULL,
    recorded_at_ms INTEGER NOT NULL,
    UNIQUE (provider, settlement_ref),
    UNIQUE (provider, provider_payment_id)
);

-- Confirmed external transfers are account-wide. A reversal must never erase a payment.
CREATE TABLE creator_card_payments (
    receipt_ref TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    creator_id TEXT NOT NULL,
    currency TEXT NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    paid_at_ms INTEGER NOT NULL,
    recorded_at_ms INTEGER NOT NULL
);
CREATE INDEX creator_card_payments_account ON creator_card_payments(provider, creator_id, currency);
CREATE INDEX card_orders_creator_tickets ON card_orders(provider, creator_id, status) WHERE upload_request IS NULL;
