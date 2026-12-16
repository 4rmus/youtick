-- NULL keeps existing orders on the ticket path. Uploads share the provider event,
-- reference and payment uniqueness constraints, and reserve their future publication ID.
ALTER TABLE card_orders ADD COLUMN upload_request TEXT;
CREATE UNIQUE INDEX card_orders_upload_job ON card_orders(publication_id) WHERE upload_request IS NOT NULL;

-- Cleeng can deliver one payment under multiple delivery IDs. A different
-- payment for the same upload needs its own ledger entry for manual recovery.
ALTER TABLE card_ledger ADD COLUMN upload_payment_id TEXT;
CREATE UNIQUE INDEX card_ledger_upload_sale ON card_ledger(provider, upload_payment_id)
    WHERE kind = 'sale' AND upload_payment_id IS NOT NULL;
