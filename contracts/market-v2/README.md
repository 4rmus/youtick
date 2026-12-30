# youtick Market v2 contract

Status: `DEPLOYED_ON_V2_TESTNET / NOT_ON_MAINNET`. The V2 testnet bootstrap created the contract
on 2026-10-08 (run 37832347847, `PASS`); owner-signed self-upgrades on 2026-10-14 (refund rule),
2026-10-15 (gate E8.0) and 2026-10-22 (gate MC, code sha256 `4edfd54d…f0fd`) are recorded in
`docs/v2-testnet-runbook.md` (PROVIDER, testnet).
These are dated records: the code hash on chain may be newer than this source or older, so
compare it against a CI artifact before relying on it. The tests in this crate are LOCAL_TEST
only.

This crate is the V2 Market. It is forked from `contracts/nft-ticket` at the merged self-upgrade
gate (#257) and goes to mainnet under a new contract ID with empty state. Nothing is migrated
from V1. The V1 pilot is retired.

The byte formats it accepts are defined in `protocol/youtick-market-v2`.

## What changed from V1 (gate E3a)

- **Tickets instead of account entitlements.** A ticket is keyed by
  `ticket_id = sha256(ticket public key)` and never records the buyer account.
  - `has_entitlement` and the `livepeer-v1:entitlements` collection are gone.
  - `get_ticket(ticket_id)` reads a ticket.
  - `get_tickets({ ticket_ids })` is a read-only recovery view for 1–20 lowercase
    SHA-256 hex IDs. It returns the same ticket or explicit null at every position,
    including duplicates. It uses the existing ticket store without a migration.
    The RPC provider can associate IDs submitted together. Use a final view call,
    never a transaction, and never log the request body.
- **Purchase.** USDC `ft_transfer_call` with `msg.action = "buy_ticket_v2"` (strict JSON,
  unknown fields rejected). The contract verifies:
  - canonical keys, hex values and integers, and signature expiries at most one hour ahead;
  - the ticket key's `purchase_device` signature;
  - youtick's VAT attestation for an allowlisted `key_version`;
  - that the amount equals the publication price.
  A reused `ticket_id`, a paused market, an inactive publication or a wrong amount returns the
  full amount.
- **Escrow.** The whole gross amount stays in escrow (`get_escrow_balance`).
  - VAT, the platform share (floor of 5% of net) and the creator share are recorded on the
    ticket.
  - Nothing is credited to creator or platform balances at purchase.
  - VAT above a 27% inclusive rate is rejected.
- **Minimum price** is 5 USDC, VAT included.
- **VAT keys.** One key is set at init. The admin or guardian can revoke a key at once
  (`revoke_vat_key`). Adding a key widens authority and will need a timelock.
- **Tax account.** `tax_account_id` is set at init and must differ from the platform and bridge
  accounts.
- **Devices.**
  - The purchase stores one ticket device: session key, certificate hash, 30-day expiry and
    `device_epoch = 0`.
  - Account devices (`activate_playback_device`) remain only for the creator's preview of their
    own publication.
- **Events.** `ticket_purchased` uses the protocol envelope `youtick_market` / `2.0.0` with no
  buyer account. Upload, publication and governance events are unchanged from V1.

Roles, timelocks, guardian controls, withdrawals and the hash-first self-upgrade path are unchanged.

## Stream media

Market V2 accepts `paid-media-v1` with the exact SHA-256 from the
[Stream descriptor](../../protocol/paid-media-v1/stream-profile.json).
The upload client, relayer, Market and Bridge must agree before a new upload can be funded.
Only Stream publications can be sold or marked watched. The retired public upload initializer,
profile switch and compact wallet message format are unavailable.

A new deployment initializes collections using `market-v2:` prefixes.
Existing serialized collections retain their stored prefixes on upgrade.
Use a fresh test market when an empty catalog is required.

### Ticket storage

Ticket values use a version byte followed by packed Borsh fields. The existing map
key supplies the ticket ID. Device and ticket keys and digests use their binary
forms. A card ticket omits the zero-valued USDC fields. The public Ticket JSON,
payment reference index, signed messages and events are unchanged. A void clears
the device list and retains the sale and its reference for reconciliation.

The reader recognizes original values by the leading Borsh length of the 64-byte
ID. Only writes convert them. The map root and prefix stay identical. After any
packed write, every subsequent version must support this decoder. Migration
advances state version 3 to 4 before reopening, so a version 3 binary cannot
pass its migration check. Recover with a reviewed version 4 compatible build.

Local near-sdk tests with a 39-byte publication ID, a 64-byte creator ID and one
device measured 543 bytes per card sale including the reference index, down from
803. Watching added zero bytes. Voiding freed 80 bytes, retaining 463. These
figures vary with ID length and device count. Storage still grows with sales.

## Settlement (gate E3b, refund rule 2026-10-14)

Refund rule (owner decision 2026-10-10, the same as Cleeng's standard policy for card sales):
refunds are for technical failure, content not as described, or takedown; not for a change of
mind. youtick decides, so the creator share stays in escrow until the refund window closes.

- **`mark_watched(ticket_id)`** — Bridge role only, unfrozen; the Bridge calls it before the
  first playback token. It records the watch and moves no money.
  - A purchased crypto ticket becomes `watched_in_escrow`; a card ticket becomes `watched`.
  - `ticket_watched` carries `settled: false`.
  - On a watched, watched-in-escrow or released ticket it does nothing. A refunded or voided
    ticket, or a taken-down publication, makes it fail.
- **`refund_ticket(ticket_id, refund_to, expires_at_ms, signature)`** — the ticket key signs
  where the whole gross amount goes; the payment operator submits once youtick approves.
  - Allowed for `purchased` and `watched_in_escrow` crypto tickets, for 30 days after purchase.
  - After a takedown anyone may submit the signature, with no time limit.
  - The signature may be up to 7 days ahead (other ticket signatures: 1 hour), so a request
    signed by the buyer survives the 72-hour decision.
  - A failed transfer restores the ticket's previous status and the escrow. A completed refund
    clears the devices and emits `ticket_refunded`.
  - The payment operator cannot change the recipient. Like card voids, the guardian's purchase
    pause stops operator refunds (a compromised operator could otherwise run old or declined
    requests during its rotation timelock); after a takedown the buyer's own refund stays open.
- **`release_expired(ticket_ids)`** — anyone, 1–25 tickets per call (NEAR caps a call's logs at
  16,384 bytes). A `purchased` or `watched_in_escrow` crypto ticket older than 30 days becomes
  `released`: VAT to the tax balance, the platform share to the platform balance and the creator
  share to the creator balance.
  - Ineligible IDs are skipped, including tickets of taken-down publications.
  - A released ticket stays playable, and a later `mark_watched` pays nothing.
- **`withdraw_tax_balance()`** — the tax or platform account sends the VAT to `tax_account_id`.
  A failed transfer restores the balance.
- **Testnet tickets from the earlier code.** That code settled a crypto ticket on
  `mark_watched` and pushed the creator share (`creator_payout_credited` on a failed push). Such
  tickets stay `watched`: they play, and they are never refunded or released.
  `watched_in_escrow` is appended last to `TicketStatus`, so the stored tickets still decode.

## Devices (gate E3c)

- **`add_device(ticket_id, session_public_key, certificate_sha256, device_epoch, expires_at_ms, signature)`**
  — the ticket key signs, and anyone submits (normally the relayer), so the viewer sends no
  transaction.
  - At most 3 devices are active, each valid for 30 days. Re-adding a key renews it, and a
    fourth device is refused until one expires or is explicitly removed.
  - It works for purchased, watched, watched-in-escrow and released tickets. It fails for refunded or voided
    tickets and for taken-down publications.
- **`revoke_device(...)`** — signed by the holder.
- **`platform_revoke_device(ticket_id, session_public_key)`** — platform account only, for
  example when a leak is traced through the watermark.
- **Device epoch.** Every revocation increments `device_epoch`. Any `add_device` signature made
  for an older epoch is rejected, so a revoked device cannot be restored with an old signature.
- **Authoritative source.** `get_ticket` is the authoritative device list; events are not.
  - Revocations emit `device_revoked`.
  - Expiry is implicit in `expires_at_ms`.
  - A completed refund clears all devices together with `ticket_refunded`.
  - Devices stay on taken-down publications.
- **What the Bridge must check before each token:** the ticket is playable, the publication is
  not taken down, the session key is listed and unexpired, and the certificate hash matches.
- **Limit.** A platform revocation stops one device. The ticket-key holder can sign a new device.
  Blocking a leaking ticket entirely is a Bridge policy, not a contract rule.

## Direct Studio (fresh testnet only)

See [direct sign-in and settlement](../../docs/architecture/direct-identity.md).
The paused, non-beta admin switch is one-way. New card jobs require a Studio
signature to install or replace the upload key. Only a bound wallet can pay
a subsequent `create_studio_job` fee in Circle USDC. New jobs use distinct
raw storage markers. Legacy jobs and settled balances keep their authority.
No account migration or deployment is implicit.

After paid activation, a creator may enroll a single recovery signer.
The original and recovery signers must approve the same
[policy and keys](../../protocol/youtick-market-v2/README.md#studio-recovery-and-publication-authority).
The separate `enroll_google_studio` action stores an immutable mode marker.
After a managed move, the replacement key cannot bind a first payee.
Preserve the marker on upgrades. A build that ignores it is unsafe for rollback.
Google identity checks happen off chain. Market enforces the two signatures,
expiry, current key and epoch, and never takes a Google credential.

## Card tickets (gate E3d)

- **Payment operator.** `payment_operator_id` is set at init and must differ from the Bridge,
  platform, admin, guardian and takedown accounts and from the tax account. It rotates like the other roles
  (`GovernanceRole::PaymentOperator`, timelocked on mainnet).
- **`issue_card_ticket(ticket_public_key, publication_id, device, payment_reference_hmac, gross_minor, currency)`**
  — payment operator only, after a verified provider purchase event. No tokens move.
  - The ticket key's `card_purchase` signature binds the device, the payment reference, the
    amount and the currency. The operator cannot change what the buyer signed, and a crypto
    signature does not work here.
  - Each `payment_reference_hmac` and each `ticket_id` can be used only once.
  - It follows the purchase pause and needs an `ACTIVE` publication. If it fails, the payment
    service must refund the card payment.
  - No deposit (gate E8.0): the ticket's storage is paid from the contract's reserve headroom,
    the NEAR above the storage stake and `near_operational_reserve`
    (`get_storage_reserve_status`), so the operator signs with a function-call access key. A
    deposit is refused. When the headroom does not cover the ticket the call fails with
    "Card ticket storage exceeds the operational reserve headroom" and nothing is written; a
    compromised operator can therefore spend at most the headroom, never the reserve. The
    headroom includes `platform_near_balance` (NEAR upload fees), so such tickets can make
    `withdraw_platform_near` fail until the account is topped up; no creator or buyer balance is
    affected (those are USDC).
- **`void_card_ticket(ticket_id, reason)`** — payment operator only; the reason is `refund` or
  `chargeback`.
  - The ticket becomes `voided` and its devices are cleared.
  - The record and its reference stay.
  - Card tickets are never refunded or released on chain.
  - The guardian's purchase pause also stops voids, so a compromised operator cannot revoke
    paid tickets while its replacement waits out the rotation timelock.
- **Watching.** `mark_watched` on a card ticket records the watch and moves no money.

## Not yet implemented

| Gate | Adds |
|---|---|
| Later | Timelocked addition of VAT keys |

There will be no brake for new creators and no upload-fee waiver (owner decision, 2026-10-07).
Invited creators receive a single-use invite link with USDC credit for upload fees. That is
handled in onboarding, outside the contract.

## Checks

See `docs/testing.md` (Market v2 contract).

The integration suite includes a cross-implementation test. It feeds the protocol's golden
purchase vector to the contract and compares the emitted event field by field.

Local and sandbox results are LOCAL_TEST evidence only.
