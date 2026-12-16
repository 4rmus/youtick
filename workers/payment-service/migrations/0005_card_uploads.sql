-- NULL keeps existing orders on the ticket path. Uploads share the provider event,
-- reference and payment uniqueness constraints, and reserve their future publication ID.
ALTER TABLE card_orders ADD COLUMN upload_request TEXT;
CREATE UNIQUE INDEX card_orders_upload_job ON card_orders(publication_id) WHERE upload_request IS NOT NULL;
