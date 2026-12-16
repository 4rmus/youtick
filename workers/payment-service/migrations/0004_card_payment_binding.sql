-- Provider IDs stay in the order book. Existing orders retain their original references.
ALTER TABLE card_orders ADD COLUMN provider_customer_id TEXT;
ALTER TABLE card_orders ADD COLUMN provider_payment_id TEXT;
CREATE UNIQUE INDEX card_orders_payment ON card_orders (provider, provider_payment_id)
    WHERE provider_payment_id IS NOT NULL;
