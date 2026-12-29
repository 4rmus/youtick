#!/usr/bin/env bash
# Read-only provenance checks. Repeat after the environment approval.
set -euo pipefail
repo=4rmus/youtick
[[ "$GITHUB_REPOSITORY" == "$repo" && "$GITHUB_REF" == refs/heads/main ]] || exit 1
[[ "$GITHUB_EVENT_NAME" == workflow_dispatch && "$GITHUB_RUN_ATTEMPT" == 1 ]] || exit 1
[[ "$SOURCE_SHA" =~ ^[0-9a-f]{40}$ && "$SOURCE_SHA" == "$GITHUB_SHA" ]] || exit 1
[[ "$CI_RUN_ID" =~ ^[1-9][0-9]*$ && "$POLICY_SHA" =~ ^[0-9a-f]{64}$ ]] || exit 1
[[ "$(git rev-parse HEAD)" == "$SOURCE_SHA" ]] || exit 1
[[ "$(sha256sum contracts/viewer-gate/bootstrap-policy.json | cut -d ' ' -f 1)" == "$POLICY_SHA" ]] || exit 1
[[ "$(gh api "repos/$repo/commits/main" --jq .sha)" == "$SOURCE_SHA" ]] || exit 1

dir="$RUNNER_TEMP/viewer-ci"
mkdir "$dir"
gh api "repos/$repo/actions/runs/$CI_RUN_ID" > "$dir/ci.json"
jq -e --arg sha "$SOURCE_SHA" --arg repo "$repo" --arg run "$CI_RUN_ID" '
  (.id|tostring) == $run and .head_sha == $sha and .head_branch == "main"
  and .head_repository.full_name == $repo and .event == "push"
  and .path == ".github/workflows/ci.yml" and .status == "completed"
  and .conclusion == "success" and .run_attempt >= 1' "$dir/ci.json" >/dev/null
attempt="$(jq -er .run_attempt "$dir/ci.json")"
gh api "repos/$repo/actions/runs/$CI_RUN_ID/attempts/$attempt/jobs?per_page=100" > "$dir/jobs.json"
for name in 'CI Gate' 'Contracts (tests)' 'Contracts (quality)' 'Relayer' 'Repository and release tests' \
    'Production WASM Dependency Audit' 'Runtime Dependency Audit' 'Retain exact V2 runtime artifact' \
    'CodeQL / CodeQL (rust)' 'CodeQL / CodeQL (javascript-typescript)'; do
    jq -e --arg name "$name" --arg sha "$SOURCE_SHA" '
      [.jobs[] | select(.name==$name)] | length==1 and .[0].head_sha==$sha and .[0].conclusion=="success"
    ' "$dir/jobs.json" >/dev/null || { echo "Missing required check: $name" >&2; exit 1; }
done
gh api "repos/$repo/actions/runs/$CI_RUN_ID/artifacts?per_page=100" | \
    jq -e --arg sha "$SOURCE_SHA" --arg run "$CI_RUN_ID" '
      [.artifacts[] | select(.name==("viewer-gate-"+$sha))]
      | if length==1 and .[0].expired==false and .[0].workflow_run.head_sha==$sha
        and (.[0].workflow_run.id|tostring)==$run and .[0].size_in_bytes<=65536
        then .[0] else error("viewer_artifact_identity") end' > "$dir/artifact.json"
id="$(jq -er '.id|tostring|select(test("^[1-9][0-9]*$"))' "$dir/artifact.json")"
gh api "repos/$repo/actions/artifacts/$id/zip" > "$dir/gate.zip"
python3 - "$dir" <<'PY'
import hashlib, json, pathlib, sys, zipfile
root = pathlib.Path(sys.argv[1])
metadata = json.loads((root / 'artifact.json').read_text())
archive = root / 'gate.zip'
if 'sha256:' + hashlib.sha256(archive.read_bytes()).hexdigest() != metadata['digest']:
    raise SystemExit('viewer_archive_digest')
with zipfile.ZipFile(archive) as z:
    if z.namelist() != ['viewer-gate.wasm'] or z.infolist()[0].file_size > 18000:
        raise SystemExit('viewer_archive_contents')
    (root / 'viewer-gate.wasm').write_bytes(z.read('viewer-gate.wasm'))
PY
gh attestation verify "$dir/viewer-gate.wasm" --repo "$repo" \
    --signer-workflow "$repo/.github/workflows/ci.yml" --source-digest "$SOURCE_SHA" \
    --source-ref refs/heads/main --deny-self-hosted-runners --format json > "$dir/attestation.json"
jq -e --arg run "https://github.com/$repo/actions/runs/$CI_RUN_ID/attempts/$attempt" '
  [.[] | select(.verificationResult.signature.certificate.runInvocationURI == $run)
        | select(.verificationResult.verifiedTimestamps | length > 0)] | length > 0
' "$dir/attestation.json" >/dev/null

if [[ "$OPERATION" == INSTALL_AND_REMOVE_OWNER_KEY ]]; then
    gh api "repos/$repo/environments/v2-testnet" | jq -e '
      .name=="v2-testnet" and (.protection_rules | any(.type=="required_reviewers"
      and .prevent_self_review==true and (.reviewers|length)>0))' >/dev/null
    gh api --paginate --slurp "repos/$repo/actions/artifacts?name=viewer-v3-install-attempt&per_page=100" | \
        jq -e 'type=="array" and length>0 and all(.[]; (.artifacts|type=="array"))
            and ([.[].artifacts[]|select(.name=="viewer-v3-install-attempt")]|length==0)' >/dev/null
fi
