-- Authenticated Cleeng ticket deliveries only. Never infer evidence for earlier notices.
ALTER TABLE card_events ADD COLUMN provider_payment_id TEXT;
ALTER TABLE card_events ADD COLUMN provider_customer_id TEXT;
ALTER TABLE card_events ADD COLUMN payment_gateway TEXT;
ALTER TABLE card_events ADD COLUMN charged_minor INTEGER;
ALTER TABLE card_events ADD COLUMN charged_currency TEXT;
