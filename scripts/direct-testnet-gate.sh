#!/usr/bin/env bash
# Only public GitHub metadata and the attested Market binary enter the setup plan.
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$GITHUB_REPOSITORY" == 4rmus/youtick && "$GITHUB_RUN_ATTEMPT" == 1 ]]
[[ "$GITHUB_EVENT_NAME" == workflow_dispatch && "$GITHUB_REF" == refs/heads/main ]]
[[ "$SOURCE_SHA" =~ ^[a-f0-9]{40}$ && "$SOURCE_SHA" == "$GITHUB_SHA" && "$CI_RUN_ID" =~ ^[1-9][0-9]*$ ]]
[[ "$DIRECT_STAGE" =~ ^(plan|provision|reconcile|closed|login|acceptance|close)$ ]]
if [[ "$DIRECT_STAGE" == acceptance && "${PREVIOUS_RUN:-}" == 53137053375 ]]; then
    [[ "$CONFIRMATION" == DIRECT_01_ACCEPTANCE_UPDATE ]] || exit 1
else
    [[ "$CONFIRMATION" == "DIRECT_01_${DIRECT_STAGE^^}" ]] || exit 1
fi
repo="repos/$GITHUB_REPOSITORY"
[[ "$(gh api "$repo/commits/main" --jq .sha)" == "$SOURCE_SHA" ]]
gh api "$repo/environments/v2-testnet" | jq -e '.protection_rules | any(.type=="required_reviewers" and (.reviewers|length)>0)' >/dev/null
attempt="$(gh api "$repo/actions/runs/$CI_RUN_ID" | jq -er --arg sha "$SOURCE_SHA" --arg repo "$GITHUB_REPOSITORY" '
    select(.event=="push" and .head_branch=="main" and .head_sha==$sha and .head_repository.full_name==$repo
    and .path==".github/workflows/ci.yml" and .status=="completed" and .conclusion=="success") | .run_attempt')"
[[ "$attempt" =~ ^[1-9][0-9]*$ ]]
if [[ "$1" == recheck ]]; then
    test "$attempt" = "$CI_ATTEMPT"
    exit
fi
[[ "$1" == prepare ]]
echo "attempt=$attempt" >> "$GITHUB_OUTPUT"
mkdir "$RUNNER_TEMP/market"
gh run download "$CI_RUN_ID" --repo "$GITHUB_REPOSITORY" --name "v2-contracts-$SOURCE_SHA" --dir "$RUNNER_TEMP/market"
cd "$RUNNER_TEMP/market"
test -s youtick_market_v2.wasm && test ! -L youtick_market_v2.wasm
cmp market-v2.Cargo.lock "$GITHUB_WORKSPACE/contracts/market-v2/Cargo.lock"
jq -e --arg sha "$SOURCE_SHA" --arg run "$CI_RUN_ID" --arg attempt "$attempt" \
    '. == {schema:"youtick.v2-runtime-artifact.v1",source_sha:$sha,ci:{run_id:$run,run_attempt:$attempt}}' provenance.json >/dev/null
for file in youtick_market_v2.wasm market-v2.Cargo.lock provenance.json; do
    gh attestation verify "$file" --repo "$GITHUB_REPOSITORY" --source-ref refs/heads/main --source-digest "$SOURCE_SHA" \
      --signer-workflow "$GITHUB_REPOSITORY/.github/workflows/ci.yml" --deny-self-hosted-runners --format json |
      jq -e --arg run "https://github.com/$GITHUB_REPOSITORY/actions/runs/$CI_RUN_ID/attempts/$attempt" \
      'any(.[]; .verificationResult.statement.predicate.runDetails.metadata.invocationId==$run and (.verificationResult.verifiedTimestamps|length)>0)' >/dev/null
done
