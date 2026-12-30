-- An external beneficiary record version identifies a verified destination.
-- Keep bank details outside D1. The matching approval uses request_id as approval_id.
-- Cancellation and payment are derived from existing approvals and receipts.
CREATE TABLE creator_payout_requests (
    sequence INTEGER PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE CHECK (length(request_id)=32 AND request_id NOT GLOB '*[^0-9a-f]*'),
    provider TEXT NOT NULL,
    creator_id TEXT NOT NULL,
    currency TEXT NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    beneficiary_ref TEXT NOT NULL CHECK (length(beneficiary_ref)=32 AND beneficiary_ref NOT GLOB '*[^0-9a-f]*'),
    requested_at_ms INTEGER NOT NULL,
    declined_by TEXT,
    declined_at_ms INTEGER CHECK (declined_at_ms >= requested_at_ms),
    CHECK ((declined_by IS NULL) = (declined_at_ms IS NULL))
);
CREATE INDEX creator_request_account ON creator_payout_requests(provider, creator_id, currency, sequence DESC);
