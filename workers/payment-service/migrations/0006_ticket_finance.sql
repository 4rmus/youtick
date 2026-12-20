-- The offer is not the amount charged. Keep historical orders and all original ledger entries.
ALTER TABLE card_orders ADD COLUMN charged_minor INTEGER CHECK (charged_minor > 0);
ALTER TABLE card_orders ADD COLUMN charged_currency TEXT CHECK (length(charged_currency) = 3);
ALTER TABLE card_orders ADD COLUMN vat_minor INTEGER CHECK (vat_minor >= 0 AND vat_minor < charged_minor);
ALTER TABLE card_orders ADD COLUMN processing_fee_minor INTEGER CHECK (processing_fee_minor >= 0);
ALTER TABLE card_orders ADD COLUMN cost_report_id TEXT;
CREATE UNIQUE INDEX card_cost_report ON card_orders(provider, cost_report_id) WHERE cost_report_id IS NOT NULL;
-- An ambiguous refund is evidence for review, not a confirmed ledger debit.
ALTER TABLE card_events ADD COLUMN amount_minor INTEGER;
ALTER TABLE card_events ADD COLUMN currency TEXT;
CREATE INDEX card_events_order ON card_events(order_id, outcome);
CREATE INDEX card_ledger_order ON card_ledger(order_id, kind);
