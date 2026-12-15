# Release runbook

The protected [V2 workflows](v2-testnet-runbook.md) handle the relayer, payment
service, read model and Stream Bridge. The [public site workflows](cloudflare-release.md)
keep media operations disabled. V1 bootstrap, code updates and deployment have been removed.

## Preconditions

- Bind the release to the reviewed main commit and its successful CI run.
- Verify the Market V2 and CKD gate artifacts and the Stream descriptor hash.
- Verify the operator key has exactly the four Market V2 methods in the V2 runbook.
- Check that the web build uses the same Market, Bridge origin and Stream customer code.
- Obtain the environment owner's approval before any provider or chain change.

## Staging

Use the closed mode first. Verify the disabled routes, current account and deployment identity
before requesting acceptance mode. Test an upload, checkout, ticket playback and refund under
the approved testnet scope. Record the deployed hashes and evidence. A new Market deployment
starts with empty collections. A code upgrade preserves serialized collection handles.

## Rollback

Disable the web and Worker gates first, then restore the last reviewed web and
Worker versions. Contract state is not rolled back; pause affected operations
and use a reviewed fix-forward. Record what changed and verify that playback
tokens and new upload intents are no longer issued.

When disabling new multi-asset quotes, retain the 1Click secret until every
known deposit reaches a terminal status. No automatic conversion back to the
source asset is attempted after USDC reaches the user's NEAR account.
