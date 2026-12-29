// Workflow entry point. An operator signs only the reviewed transaction
// hash outside Actions. Only its detached signature enters the protected job.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { confirm, digest, materials, prepare, rpc, sources, verify, verificationPins } from './bootstrap.mjs';

const requireStep = ok => { if (!ok) throw new Error('installation_guard'); };
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function checkContext(env, step) {
    requireStep(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted'
        && env.GITHUB_REPOSITORY === '4rmus/youtick' && env.GITHUB_REF === 'refs/heads/main'
        && env.GITHUB_WORKFLOW_REF === '4rmus/youtick/.github/workflows/bootstrap-viewer-testnet.yml@refs/heads/main'
        && env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_RUN_ATTEMPT === '1'
        && env.SOURCE_SHA === env.GITHUB_SHA && /^[0-9a-f]{40}$/.test(env.SOURCE_SHA)
        && /^[1-9][0-9]*$/.test(env.CI_RUN_ID) && hex(env.POLICY_SHA));
    if (step === 'prepare') {
        requireStep(env.GITHUB_JOB === 'plan' && ['PLAN_ONLY','INSTALL_AND_REMOVE_OWNER_KEY'].includes(env.OPERATION) && !env.TX_HASH);
    } else if (step === 'verify') {
        requireStep(env.GITHUB_JOB === 'plan' && env.OPERATION === 'VERIFY_ONLY' && env.TX_HASH);
    } else {
        requireStep(['validate','submit'].includes(step) && env.OPERATION === 'INSTALL_AND_REMOVE_OWNER_KEY'
            && env.GITHUB_JOB === 'install' && !env.TX_HASH && hex(env.PLAN_SHA));
    }
}

export async function submitOnce(input, plan, signature, send, now) {
    const signed = await confirm(input, plan, signature, send, now);
    // After the single broadcast, a timeout or any mismatch is ambiguous.
    // Never repeat the send or build a new transaction on failure.
    const response = await send(sources[0], 'send_tx', { signed_tx_base64: signed, wait_until: 'FINAL' });
    requireStep(response.transaction?.hash === plan.hash);
    await verify(input, plan.hash, send, Date.now());
}

async function main(step, env) {
    checkContext(env, step);
    const root = env.RUNNER_TEMP;
    const path = join(root, 'viewer-plan.json');
    const source = readFileSync('contracts/viewer-gate/bootstrap-policy.json');
    requireStep(digest(source) === env.POLICY_SHA);
    const policy = JSON.parse(source);
    if (step === 'verify') {
        await verify(verificationPins(policy), env.TX_HASH, rpc, Date.now());
        console.log('Confirmed the final receipt and gate state at both endpoints.');
        return;
    }
    const input = materials(policy, readFileSync(join(root, 'viewer-ci/viewer-gate.wasm')));
    for (const [name, pin] of [['account-history',policy.accountHistoryReviewSha256],
        ['setup',policy.setupReviewSha256],['recovery-lifecycle',policy.recoveryLifecycleReviewSha256]]) {
        const record = readFileSync('contracts/viewer-gate/' + name + '-review.md');
        requireStep(record.length > 0 && digest(record) === pin);
    }
    if (step === 'prepare') {
        const plan = await prepare(input, rpc, Date.now());
        const summary = { account:plan.account, source:env.SOURCE_SHA, ci:env.CI_RUN_ID, policy:env.POLICY_SHA,
            wasm:policy.wasmSha256, verifier:policy.verifierSha256, owner:policy.ownerPublicKey,
            recovery:policy.recoveryPublicKey, voters:policy.voters, allowanceYocto:policy.allowanceYocto,
            reserveYocto:plan.reserve, balanceYocto:plan.balance, nonce:plan.nonce, txHash:plan.hash };
        const bytes = JSON.stringify({summary, plan}) + '\n';
        writeFileSync(path, bytes, {flag:'wx'});
        appendFileSync(env.GITHUB_OUTPUT, 'plan_sha=' + digest(bytes) + '\n');
        appendFileSync(env.GITHUB_STEP_SUMMARY, [
            '## Viewer gate on NEAR testnet', '',
            'Deploy, initialize, add the recover-only key and permanently remove the sole full-access key.',
            'Zero transfer and deposit. Gas and storage are charged to the existing account.',
            'Review the unsigned bytes and pins before authorizing. Never sign rehearsal materials.',
            '', '    ' + JSON.stringify(summary), '',
        ].join('\n'));
        return;
    }
    const bytes = readFileSync(path);
    requireStep(digest(bytes) === env.PLAN_SHA);
    const {plan,summary} = JSON.parse(bytes);
    requireStep(summary.source === env.SOURCE_SHA && summary.policy === env.POLICY_SHA
        && summary.ci === env.CI_RUN_ID && summary.txHash === plan.hash);
    if (step === 'validate') {
        await confirm(input, plan, env.OWNER_SIGNATURE, rpc, Date.now());
        writeFileSync(join(root,'attempt.json'), JSON.stringify(summary), {flag:'wx'});
        return;
    }
    requireStep(env.ATTEMPT_ID && /^[1-9][0-9]*$/.test(env.ATTEMPT_ID));
    await submitOnce(input, plan, env.OWNER_SIGNATURE, rpc, Date.now());
    console.log('Confirmed the final receipt, verifier, committee and restricted key.');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    const step = process.argv[2];
    main(step, process.env).catch(error => {
        if (step === 'submit') console.error('RECONCILE_REQUIRED: inspect the recorded hash. Do not resend.');
        else console.error(/^viewer_bootstrap_[a-z_]+$/.test(error.message) ? error.message : 'viewer_bootstrap_unverified');
        process.exitCode = 1;
    });
}
