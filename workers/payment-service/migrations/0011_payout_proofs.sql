-- Short-lived reviewer challenges and consumed Studio proofs. Never store credentials.
CREATE TABLE payout_proofs (
    digest TEXT PRIMARY KEY NOT NULL,
    expires_at_ms INTEGER NOT NULL
);
CREATE INDEX payout_proofs_expiry ON payout_proofs(expires_at_ms);

-- Keep the highest observed authenticator counter across challenges.
CREATE TABLE payout_passkey_counters (
    digest TEXT PRIMARY KEY NOT NULL,
    counter INTEGER NOT NULL CHECK (counter >= 0)
);
