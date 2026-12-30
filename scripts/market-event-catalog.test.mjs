import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const REQUIRED_EVENTS = [
    'media_job_authorized',
    'media_job_upload_key_replaced',
    'publication_finalized',
    'publication_sales_suspended',
    'publication_takedown',
    'entitlement_purchased',
    'creator_balance_withdrawal_started',
    'creator_balance_withdrawal_succeeded',
    'creator_balance_withdrawal_failed',
    'platform_withdrawal_started',
    'bridge_frozen',
    'bridge_rotation_proposed',
    'bridge_rotated',
    'bridge_unfrozen',
    'quote_key_rotated',
];
const PILOT_EXTENSIONS = [
    'bridge_rotation_cancelled',
    'new_purchases_paused',
    'new_purchases_unpaused',
];
const PUBLIC_BETA_EXTENSIONS = [
    'public_testnet_beta_started',
    'public_testnet_beta_closed',
];
const ROLE_ROTATION_EXTENSIONS = [
    'role_rotation_proposed',
    'role_rotation_cancelled',
    'role_rotated',
];
const ADMIN_TIMELOCK_EXTENSIONS = [
    'bridge_unfreeze_requested',
    'bridge_unfreeze_cancelled',
    'new_purchases_unpause_requested',
    'new_purchases_unpause_cancelled',
];
const SELF_UPGRADE_EXTENSIONS = [
    'code_upgrade_proposed',
    'code_upgrade_cancelled',
    'code_upgraded',
];
const NOT_APPLICABLE_TO_FRESH_ID = ['contract_migrated'];

function sorted(values) {
    return [...new Set(values)].sort();
}

function emittedEvents(source) {
    return sorted([...source.matchAll(
        /emit_(?:market|governance)_event\(\s*"([a-z][a-z0-9_]*)"/g,
    )].map((match) => match[1]));
}

function setValues(source, name) {
    const match = source.match(new RegExp(
        `const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\);`,
    ));
    assert.ok(match, `${name} declaration missing`);
    return sorted([...match[1].matchAll(/'([a-z][a-z0-9_]*)'/g)]
        .map((value) => value[1]));
}

test('Market V2 governance and historical read-model events retain their respective catalogs', async () => {
    const [contract, neardata, rebuild, evidenceText] = await Promise.all([
        readFile(new URL('../contracts/market-v2/src/lib.rs', import.meta.url), 'utf8'),
        readFile(new URL('./fetch-neardata-market-block.mjs', import.meta.url), 'utf8'),
        readFile(new URL('./rebuild-market-read-model.mjs', import.meta.url), 'utf8'),
        readFile(new URL('../docs/architecture/event-catalog-testnet-evidence.json',
            import.meta.url), 'utf8'),
    ]);
    const historicalEmitted = sorted([...REQUIRED_EVENTS, ...PILOT_EXTENSIONS]);
    const expectedEmitted = sorted([
        ...historicalEmitted,
        'media_job_card_voided',
        ...PUBLIC_BETA_EXTENSIONS,
        ...ROLE_ROTATION_EXTENSIONS,
        ...ADMIN_TIMELOCK_EXTENSIONS,
        ...SELF_UPGRADE_EXTENSIONS,
    ]);
    const expectedAccepted = sorted([
        ...expectedEmitted,
        ...NOT_APPLICABLE_TO_FRESH_ID,
    ]);

    const marketEvents = expectedEmitted.filter(name => name !== 'entitlement_purchased');
    const v2Extensions = ['vat_key_revoked', 'direct_studio_enabled', 'creator_wallet_bound', 'studio_recovery_enrolled', 'studio_key_rotated'];
    assert.deepEqual(emittedEvents(contract), sorted([...marketEvents, ...v2Extensions]));
    for (const source of [neardata, rebuild]) {
        assert.deepEqual(setValues(source, 'MARKET_V2_V1_ENVELOPE_EVENTS'), sorted(v2Extensions));
    }
    assert.deepEqual(setValues(neardata, 'EVENT_CATALOG'), expectedAccepted);
    assert.deepEqual(setValues(rebuild, 'CATALOG'), expectedAccepted);

    const evidence = JSON.parse(evidenceText);
    assert.equal(evidence.status, 'PASS_TESTNET_FINAL');
    assert.deepEqual(sorted(evidence.events.map(({ event }) => event)), historicalEmitted);
    assert.equal(new Set(evidence.events.map((event) => [event.contract_id,
        event.block_height, event.receipt_id, event.event_index].join(':'))).size,
    historicalEmitted.length);
    assert.deepEqual(evidence.not_applicable.map(({ event, status }) => ({ event, status })), [{
        event: 'contract_migrated', status: 'NOT_APPLICABLE_FRESH_ID',
    }]);
    assert.equal(evidence.canary.bridge_frozen, true);
    assert.equal(evidence.canary.new_purchases_paused, true);
    assert.equal(evidence.canary.pending_bridge_account_id, null);
});
