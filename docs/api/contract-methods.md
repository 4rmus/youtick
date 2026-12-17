# Contract methods

The Market V2 implementation lives in `contracts/market-v2/src/lib.rs`.
See `protocol/youtick-market-v2` for shared encodings and test vectors.

## Market

Creators use `create_paid_job`, `replace_upload_key`, `restart_paid_job`,
`get_media_job`, `get_creator_balance` and `withdraw_creator_balance`.
The payment operator handles `issue_card_upload` and `void_card_upload`.

The Bridge operator key permits only `finalize_publication`, `suspend_sales`,
`mark_watched` and `release_expired`. Publications use the `paid-media-v1`
profile and Stream descriptor. Read them via `get_publication`, `get_publications`
and `get_publications_count`. The contract separately controls
`takedown_publication` and `get_takedown`.

Global purchase control:

- guardian-only `pause_new_purchases`
- admin-only `request_new_purchases_unpause`, then `unpause_new_purchases`
  once the reopen delay has elapsed; admin or guardian
  `cancel_new_purchases_unpause`
- `get_governance_state.new_purchases_paused`
- `get_governance_timelocks` (delays and pending reopen/rotation times)

Reopen delay is 24 hours on mainnet and zero on testnet. The same request,
cancel and delayed execute flow applies to `request_bridge_unfreeze`,
`cancel_bridge_unfreeze` and `unfreeze_bridge`; `execute_bridge_rotation`
waits 48 hours after `propose_bridge` on mainnet.

The pause refunds every new ticket transfer without changing balances or
entitlements. Existing entitlements and creator upload/job creation remain
available.

Operator and platform methods are restricted by the contract and must not be
exposed as browser shortcuts.

`get_storage_reserve_status` exposes storage bytes/stake, the configured NEAR
operational reserve, current balance, reserve headroom/runway and the exact
`reserve_covered` guard used by platform NEAR withdrawal. It is read-only and
does not make the source-only alert a deployed alarm.

### Market events

Market v2 emits NEP-297 `EVENT_JSON` records using
`youtick_market@1.0.0`. Every record carries `contract_id`,
`predecessor_account_id`, decimal `block_height`/`block_timestamp_ms` and a
business-key `idempotency_key`. The indexer supplies the final receipt ID and
event index.

The local source catalog includes:

- `media_job_authorized`, `media_job_upload_key_replaced`
- `publication_finalized`, `publication_sales_suspended`,
  `publication_takedown`
- `entitlement_purchased`
- `creator_balance_withdrawal_started`,
  `creator_balance_withdrawal_succeeded`,
  `creator_balance_withdrawal_failed`
- `platform_withdrawal_started`
- `bridge_frozen`, `bridge_rotation_proposed`, `bridge_rotation_cancelled`,
  `bridge_rotated`, `bridge_unfrozen`
- `new_purchases_paused`, `new_purchases_unpaused`
- `role_rotation_proposed`, `role_rotation_cancelled`, `role_rotated`
- `bridge_unfreeze_requested`, `bridge_unfreeze_cancelled`,
  `new_purchases_unpause_requested`, `new_purchases_unpause_cancelled`
- `quote_key_rotated`

`publication_finalized` also carries the public `title`, `playback_id` and
`published_at_ms` fields required to rebuild Discover/profile rows without a
second contract lookup.

Exact successful replays do not emit a second economic event. Upload public
keys are represented only by SHA-256 in replacement audit events; private keys,
provider credentials and TUS capabilities are never logged. `contract_migrated`
is intentionally absent because fresh Market v2 imports no prior state. A
timelocked self-upgrade (`propose_code_upgrade`, `cancel_code_upgrade`,
`execute_code_upgrade`, `get_pending_code_upgrade`) emits
`code_upgrade_proposed`, `code_upgrade_cancelled` and `code_upgraded`.

All 18 applicable events have exact final testnet block/hash, receipt and event
index evidence in
[`event-catalog-testnet-evidence.json`](../architecture/event-catalog-testnet-evidence.json).

## Access

Market V2 owns ticket status and device authorization. The Bridge checks
`get_ticket` and `get_publication` at finality before issuing a short-lived
Stream token. The first playback requires `mark_watched`. The contract
handles `add_device`, `revoke_device` and `platform_revoke_device`.
Historical session grants cannot authorize V2 playback.
