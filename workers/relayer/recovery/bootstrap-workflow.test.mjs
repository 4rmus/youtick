// Exercise the actual provenance script with an offline GitHub fixture.
// Never inherit API tokens or contact the live repository from these tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const file = name => readFileSync(join(root,name));
const workflow = file('.github/workflows/bootstrap-viewer-testnet.yml').toString();
const sha = createHash('sha256').update(file('contracts/viewer-gate/bootstrap-policy.json')).digest('hex');

test('only the protected installation job can receive the signature and submit once', () => {
    const [prepare, install] = workflow.split('\n  install:\n');
    assert.match(prepare,/workflow_dispatch:/);
    assert.match(prepare,/default: PLAN_ONLY/);
    assert.match(prepare,/cancel-in-progress: false/);
    assert.doesNotMatch(prepare,/secrets\.|install-viewer.mjs submit/);
    assert.doesNotMatch(workflow,/PRIVATE_KEY|pull_request_target|continue-on-error|: write\b/);
    assert.match(install,/needs: plan/);
    assert.match(install,/environment: v2-testnet/);
    assert.match(install,/inputs.operation == 'INSTALL_AND_REMOVE_OWNER_KEY'/);
    assert.match(install,/PLAN_SHA: .*needs.plan.outputs.digest/);
    assert.equal(workflow.match(/install-viewer.mjs submit/g)?.length,1);
    assert.match(install,/authorize-viewer.sh[\s\S]*install-viewer.mjs validate[\s\S]*viewer-v3-install-attempt[\s\S]*commits\/main[\s\S]*install-viewer.mjs submit/);
    assert.match(prepare,/if: inputs.operation == 'VERIFY_ONLY'\s+run: node .*install-viewer.mjs verify/);
});

test('the GitHub guard rejects drift, substituted archives, missing checks, unprotected jobs and ambiguous attempts', t => {
    const temp = mkdtempSync(join(tmpdir(),'viewer-authority-'));
    t.after(()=>rmSync(temp,{recursive:true,force:true}));
    const main = execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
    const fixture = `#!/usr/bin/env python3
import sys, json, os, hashlib, io, zipfile
args = ' '.join(sys.argv[1:])
sha = os.environ['SOURCE_SHA']
case = os.environ['FIXTURE']
repo = '4rmus/youtick'
def emit(value):
    print(json.dumps(value))
    sys.exit(0)
if args.startswith('attestation verify'):
    assert '--source-digest '+sha in args and '--source-ref refs/heads/main' in args
    assert '--signer-workflow '+repo+'/.github/workflows/ci.yml' in args and '--deny-self-hosted-runners' in args
    attempt = '2' if case == 'attest' else '1'
    uri='https://github.com/'+repo+'/actions/runs/12/attempts/'+attempt
    emit([{'verificationResult':{'verifiedTimestamps':[1], 'signature':{'certificate':{'runInvocationURI':uri}}}}])
assert args.startswith('api ') and 'repos/'+repo+'/' in args
if '/commits/main' in args:
    print('wrong' if case == 'main' else sha)
    sys.exit(0)
if '/attempts/1/jobs?' in args:
    names=['CI Gate','Contracts (tests)','Contracts (quality)','Relayer','Repository and release tests',
        'Production WASM Dependency Audit','Runtime Dependency Audit','Retain exact V2 runtime artifact',
        'CodeQL / CodeQL (rust)','CodeQL / CodeQL (javascript-typescript)']
    if case=='missing': names.pop()
    emit({'jobs':[dict(name=n,head_sha=sha,conclusion='success') for n in names]})
if '/environments/v2-testnet' in args:
    emit(dict(name='v2-testnet',protection_rules=[dict(type='required_reviewers',reviewers=[1],prevent_self_review=case!='approval')]))
if '/artifacts?name=' in args:
    if case=='unavailable': sys.exit(1)
    if case=='empty': emit([])
    emit([{'artifacts':[dict(name='viewer-v3-install-attempt')] if case=='prior' else []}])
if '/artifacts' in args:
    b=io.BytesIO()
    with zipfile.ZipFile(b,'w') as z:
        z.writestr(zipfile.ZipInfo('viewer-gate.wasm'),b'fixture')
        if case=='extra': z.writestr(zipfile.ZipInfo('unexpected'),b'untrusted')
    raw=b.getvalue()
    if args.endswith('/zip'):
        sys.stdout.buffer.write(raw)
        sys.exit(0)
    emit({'artifacts':[dict(id=88,name='viewer-gate-'+sha,expired=False,size_in_bytes=len(raw),
        digest='sha256:'+hashlib.sha256(raw if case!='digest' else b'changed').hexdigest(),
        workflow_run=dict(head_sha=sha,id=12))]})
if args.endswith('/actions/runs/12'):
    emit(dict(id=12,head_sha=sha,head_branch='main',head_repository=dict(full_name=repo),event='push',
        path='.github/workflows/ci.yml',status='completed',conclusion='failure' if case=='ci' else 'success',run_attempt=1))
sys.exit(1)
`;
    writeFileSync(join(temp,'gh'),fixture,{mode:0o700});
    const run = scenario => {
        const dir = mkdtempSync(join(temp,'run-'));
        const result = spawnSync('bash',['workers/relayer/recovery/authorize-viewer.sh'],{
            cwd:root,encoding:'utf8',env:{PATH:temp+':'+process.env.PATH,RUNNER_TEMP:dir,FIXTURE:scenario,
                SOURCE_SHA:main,POLICY_SHA:sha,GITHUB_SHA:main,GITHUB_RUN_ATTEMPT:'1',GITHUB_REF:'refs/heads/main',
                CI_RUN_ID:'12',GITHUB_REPOSITORY:'4rmus/youtick',GITHUB_EVENT_NAME:'workflow_dispatch',
                OPERATION:'INSTALL_AND_REMOVE_OWNER_KEY'},
        });
        return result;
    };
    const valid = run('ok');
    assert.equal(valid.status,0,valid.stderr);
    for (const bad of ['main','ci','missing','extra','digest','attest','approval','prior','unavailable','empty']) {
        assert.notEqual(run(bad).status,0,bad);
    }
});
