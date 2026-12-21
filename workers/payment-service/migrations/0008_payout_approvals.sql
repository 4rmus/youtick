-- Approval alone never books a transfer. A receipt closes one approval without a second write.
CREATE TABLE creator_payout_approvals (
    approval_id TEXT PRIMARY KEY NOT NULL,
    provider TEXT NOT NULL,
    creator_id TEXT NOT NULL,
    currency TEXT NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    approved_by TEXT NOT NULL,
    approved_at_ms INTEGER NOT NULL,
    cancelled_at_ms INTEGER CHECK (cancelled_at_ms >= approved_at_ms)
);
CREATE INDEX creator_approval_account ON creator_payout_approvals(provider, creator_id, currency);
-- Historical receipts have no approval ID and still count against the balance.
ALTER TABLE creator_card_payments ADD COLUMN approval_id TEXT REFERENCES creator_payout_approvals(approval_id);
CREATE UNIQUE INDEX creator_payment_approval ON creator_card_payments(approval_id) WHERE approval_id IS NOT NULL;
