import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const CLI = resolve(import.meta.dirname, "release-metadata.mjs");
const REPO_ROOT = resolve(import.meta.dirname, "..");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("PREVIEW_") && !name.startsWith("PRODUCTION_")),
);

function publicEnv(environment) {
  const prefix = environment.toUpperCase().replaceAll("-", "_");
  const webOrigin = environment === "public-testnet" ? "https://public-testnet.youtick.net"
    : environment === "preview" ? "https://preview.youtick.net" : "https://app.youtick.net";
  const bridgeOrigin =
    environment === "public-testnet" ? "https://bridge-public-testnet.youtick.net"
      : environment === "preview" ? "https://bridge-preview.youtick.net" : "https://bridge.youtick.net";
  const marketContractId = environment === "public-testnet" ? "public-video-market.testnet" : environment === "preview"
    ? "lp-arch-market-v2-260809.youtick-dev-v3.testnet"
    : "paid-media-v1.testnet";
  const accessContractId = environment === "public-testnet" ? "public-video-access.testnet" : environment === "preview"
    ? "lp-arch-access-v2-260809.youtick-dev-v3.testnet"
    : "ticket-access-v1.testnet";
  const values = {
    ...(environment === "public-testnet" ? {
      LIVEPEER_QUEUE_NAME: "youtick-livepeer-events-public-testnet",
      LIVEPEER_DLQ_NAME: "youtick-livepeer-events-dlq-public-testnet",
      MARKET_READ_MODEL_DATABASE_NAME: "youtick-market-read-model-public-testnet",
      MARKET_READ_MODEL_DATABASE_ID: "a1111111-2222-3333-4444-555555555555",
      READ_MODEL_START_BLOCK_HEIGHT: "310000000",
    } : {}),
    NEXT_PUBLIC_NEAR_NETWORK: "testnet",
    NEXT_PUBLIC_MARKET_CONTRACT_ID: marketContractId,
    NEXT_PUBLIC_ACCESS_CONTRACT_ID: accessContractId,
    NEXT_PUBLIC_APP_URL: webOrigin,
    NEXT_PUBLIC_LIVEPEER_BRIDGE_URL: bridgeOrigin,
    NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1: "false",
    NEXT_PUBLIC_ENABLE_LIVEPEER_NEAR_CREATOR_FEE: "false",
    NEXT_PUBLIC_ENABLE_SPONSORED_LIVEPEER_UPLOADS: "false",
    NEXT_PUBLIC_ENABLE_PLAYBACK_AUTHORIZER_V2: "false",
    NEXT_PUBLIC_ENABLE_PLAYBACK_SHADOW_V2: "false",
    NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL: "false",
    NEXT_PUBLIC_MARKET_READ_MODEL_URL: "",
    NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE: "off",
    NEXT_PUBLIC_USDC_CONTRACT_ID: environment === "public-testnet" ? "" : "usdc.testnet",
    NEXT_PUBLIC_LIVEPEER_CREATOR_FEE_GAS_RESERVE_YOCTO: "1",
    NEXT_PUBLIC_PAYMENT_GAS_RESERVE_YOCTO: "1",
    NEXT_PUBLIC_CREATOR_APPLICATION_TURNSTILE_SITE_KEY: "",
    NEXT_PUBLIC_CONTENT_REPORT_TURNSTILE_SITE_KEY: "",
    NEXT_PUBLIC_OPENING_NOTICE_TURNSTILE_SITE_KEY: "",
    ALLOWED_ORIGINS: webOrigin,
    NEAR_NETWORK: "testnet",
    MARKET_CONTRACT_ID: marketContractId,
    ACCESS_CONTRACT_ID: accessContractId,
    LIVEPEER_PROJECT_ID: "project-123",
    LIVEPEER_API_TOKEN_NAME: "release-token",
    LIVEPEER_CREATOR_ALLOWLIST: "",
    LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS: "1000000",
    LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS: "1000",
    LIVEPEER_PAID_MEDIA_OPERATOR_ID: "operator.testnet",
    LIVEPEER_JWT_PUBLIC_KEY: "public-key-material",
    LIVEPEER_JWT_ISSUER: webOrigin,
    NEAR_OPERATOR_ACCOUNT_ID: "bridge.testnet",
    NEAR_OPERATOR_KEY_EPOCH: "1",
    NEAR_SPONSOR_RELAYER_ACCOUNT_ID: "",
    NEAR_SPONSOR_RELAYER_KEY_EPOCH: "",
    CREATOR_FEE_QUOTE_KEY_VERSION: "1",
    LIVEPEER_BRIDGE_ENABLED: "false",
    LIVEPEER_NEW_UPLOADS_ENABLED: "false",
    LIVEPEER_PLAYBACK_ISSUANCE_ENABLED: "false",
    LIVEPEER_PLAYBACK_V2_ENABLED: "false",
    LIVEPEER_PLAYBACK_SHADOW_V2_ENABLED: "false",
    LIVEPEER_WEBHOOK_QUEUE_ENABLED: "false",
    LIVEPEER_PROVIDER_MUTATIONS_ENABLED: "false",
    LIVEPEER_OPERATOR_MUTATIONS_ENABLED: "false",
    LIVEPEER_OPERATOR_JOB_ID: "",
    UPLOAD_JOB_ARCHIVE_ENABLED: "false",
    OPERATOR_OUTBOX_ARCHIVE_ENABLED: "false",
    LIVEPEER_NEAR_CREATOR_FEE_ENABLED: "false",
    LIVEPEER_SPONSORED_UPLOADS_ENABLED: "false",
    LIVEPEER_SPONSOR_RELAYER_MUTATIONS_ENABLED: "false",
    MULTI_ASSET_PAYMENTS_MODE: "off",
    MULTI_ASSET_PAYMENT_ASSET_IDS: "",
  };
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [`${prefix}_${name}`, value]));
}

function run(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...CLEAN_ENV, ...env },
  });
}

function assertSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
}

function makeRelease() {
  const root = mkdtempSync(join(tmpdir(), "youtick-release-metadata-"));
  const artifactDir = join(root, "release");
  const webLock = join(root, "web-package-lock.json");
  const bridgeLock = join(root, "bridge-package-lock.json");
  const previewConfig = join(artifactDir, "preview-config.json");
  const productionConfig = join(artifactDir, "production-config.json");

  writeFileSync(join(root, ".keep"), "");
  assertSuccess(run(["config", "--environment", "preview", "--output", previewConfig], publicEnv("preview")));
  assertSuccess(
    run(["config", "--environment", "production", "--output", productionConfig], publicEnv("production")),
  );
  writeFileSync(webLock, "web lock\n");
  writeFileSync(bridgeLock, "bridge lock\n");
  writeFileSync(join(artifactDir, "web-preview.tar.gz"), "preview bundle\n");
  writeFileSync(join(artifactDir, "web-production.tar.gz"), "production bundle\n");
  writeFileSync(join(artifactDir, "bridge.tar.gz"), "bridge bundle\n");
  writeFileSync(join(artifactDir, "read-model.tar.gz"), "read model bundle\n");

  const manifestArgs = [
    "manifest",
    "--sha",
    SHA,
    "--run-id",
    "12345",
    "--run-attempt",
    "1",
    "--web-lock",
    webLock,
    "--bridge-lock",
    bridgeLock,
    "--web-preview",
    join(artifactDir, "web-preview.tar.gz"),
    "--web-production",
    join(artifactDir, "web-production.tar.gz"),
    "--bridge",
    join(artifactDir, "bridge.tar.gz"),
    "--read-model",
    join(artifactDir, "read-model.tar.gz"),
    "--preview-config",
    previewConfig,
    "--production-config",
    productionConfig,
    "--output-dir",
    artifactDir,
  ];
  assertSuccess(run(manifestArgs));
  return { artifactDir, webLock, bridgeLock, manifestArgs };
}

test("public-testnet packages an isolated closed target without changing legacy bundles", () => {
  const release = makeRelease();
  const configPath = join(release.artifactDir, "public-testnet-config.json");
  const bundlePath = join(release.artifactDir, "web-public-testnet.tar.gz");
  assertSuccess(run(["config", "--environment", "public-testnet", "--output", configPath], publicEnv("public-testnet")));
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(config.web.NEXT_PUBLIC_VIDEO_ENVIRONMENT, "public-testnet");
  assert.equal(config.bridge.VIDEO_ENVIRONMENT, "public-testnet");
  assert.equal(config.bridge.LIVEPEER_BRIDGE_ENABLED, "false");
  assert.equal(config.bridge.MARKET_READ_MODEL_DATABASE_NAME, "youtick-market-read-model-public-testnet");
  writeFileSync(bundlePath, "public testnet closed bundle\n");
  assertSuccess(run([...release.manifestArgs, "--public-testnet-config", configPath, "--web-public-testnet", bundlePath]));
  const manifest = JSON.parse(readFileSync(join(release.artifactDir, "manifest.json"), "utf8"));
  assert.equal(manifest.targets.preview.web.worker, "youtick-web-preview");
  assert.equal(manifest.targets["public-testnet"].web.worker, "youtick-web-public-testnet");
  assertSuccess(run(["verify", "--artifact-dir", release.artifactDir, "--sha", SHA,
    "--web-lock", release.webLock, "--bridge-lock", release.bridgeLock]));
  assertSuccess(run(["config", "--environment", "public-testnet", "--output", configPath], {
    ...publicEnv("public-testnet"), PUBLIC_TESTNET_ALLOWED_ORIGINS: "https://public-testnet.youtick.net,http://localhost:3000",
  }));
  assertSuccess(run([...release.manifestArgs, "--public-testnet-config", configPath, "--web-public-testnet", bundlePath]));
  assertSuccess(run(["verify", "--artifact-dir", release.artifactDir, "--sha", SHA,
    "--web-lock", release.webLock, "--bridge-lock", release.bridgeLock]));
});

test("public-testnet rejects open flags and reused beta resources", () => {
  const root = mkdtempSync(join(tmpdir(), "youtick-public-config-"));
  for (const override of [
    { PUBLIC_TESTNET_LIVEPEER_BRIDGE_ENABLED: "true" },
    { PUBLIC_TESTNET_MARKET_READ_MODEL_DATABASE_ID: "50b1e14f-2b06-444b-98cf-b828f11277ef" },
    { PUBLIC_TESTNET_LIVEPEER_QUEUE_NAME: "youtick-livepeer-events-testnet" },
    { PUBLIC_TESTNET_LIVEPEER_DLQ_NAME: "youtick-livepeer-events-dlq-testnet" },
    { PUBLIC_TESTNET_NEAR_NETWORK: "mainnet", PUBLIC_TESTNET_NEXT_PUBLIC_NEAR_NETWORK: "mainnet" },
    { PUBLIC_TESTNET_MARKET_CONTRACT_ID: "lp-arch-market-v2-260809.youtick-dev-v3.testnet",
      PUBLIC_TESTNET_NEXT_PUBLIC_MARKET_CONTRACT_ID: "lp-arch-market-v2-260809.youtick-dev-v3.testnet" },
  ]) {
    const result = run(["config", "--environment", "public-testnet", "--output", join(root, "config.json")],
      { ...publicEnv("public-testnet"), ...override });
    assert.notEqual(result.status, 0);
  }
});

test("public-testnet accepts only the optional exact localhost lab origin without changing other settings", () => {
  const root = mkdtempSync(join(tmpdir(), "youtick-public-lab-origin-"));
  const output = join(root, "config.json");
  const env = publicEnv("public-testnet");
  assertSuccess(run(["config", "--environment", "public-testnet", "--output", output], env));
  const base = JSON.parse(readFileSync(output));
  assert.equal(base.bridge.ALLOWED_ORIGINS, "https://public-testnet.youtick.net");
  env.PUBLIC_TESTNET_ALLOWED_ORIGINS += ",http://localhost:3000";
  assertSuccess(run(["config", "--environment", "public-testnet", "--output", output], env));
  const lab = JSON.parse(readFileSync(output));
  assert.equal(lab.bridge.ALLOWED_ORIGINS, "http://localhost:3000,https://public-testnet.youtick.net");
  lab.bridge.ALLOWED_ORIGINS = base.bridge.ALLOWED_ORIGINS;
  assert.deepEqual(lab, base);
});

test("localhost lab origin does not permit other addresses or weaken Preview and Production", () => {
  const root = mkdtempSync(join(tmpdir(), "youtick-invalid-lab-origin-"));
  for (const origin of ["*", "http://localhost:3001", "http://127.0.0.1:3000", "http://[::1]:3000",
    "https://localhost:3000", "http://localhost:3000/path", "http://localhost:3000/", "http://user@localhost:3000",
    "http://localhost:3000?x=1", "http://localhost:3000#x", "http://localhost.evil.test:3000", "https://other.youtick.net"]) {
    const result = run(["config", "--environment", "public-testnet", "--output", join(root, "bad.json")], {
      ...publicEnv("public-testnet"), PUBLIC_TESTNET_ALLOWED_ORIGINS: `https://public-testnet.youtick.net,${origin}`,
    });
    assert.notEqual(result.status, 0, origin);
  }
  assert.notEqual(run(["config", "--environment", "public-testnet", "--output", join(root, "missing-public.json")], {
    ...publicEnv("public-testnet"), PUBLIC_TESTNET_ALLOWED_ORIGINS: "http://localhost:3000",
  }).status, 0);
  for (const environment of ["preview", "production"]) {
    const env = publicEnv(environment);
    env[`${environment.toUpperCase()}_ALLOWED_ORIGINS`] += ",http://localhost:3000";
    assert.notEqual(run(["config", "--environment", environment, "--output", join(root, `${environment}.json`)], env).status, 0);
  }
});

test("workflows keep cumulative Preview release provenance", () => {
  const ci = readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
  const preview = readFileSync(join(REPO_ROOT, ".github/workflows/deploy-preview.yml"), "utf8");
  const promote = readFileSync(join(REPO_ROOT, ".github/workflows/promote-production.yml"), "utf8");
  const gate = ci.slice(ci.indexOf("  ci-gate:"));

  assert.match(gate, /\n      - tooling\n/);
  assert.match(ci.slice(ci.indexOf("\n  tooling:\n"), ci.indexOf("\n  ci-gate:\n")), /- name: Test release tooling/);
  assert.doesNotMatch(ci, /release-signal/);
  assert.match(preview, /vars\.DEPLOY_PREVIEW_ENABLED == 'true'/);
  assert.match(preview, /gh api --paginate --slurp/);
  assert.match(preview, /\.path == "\.github\/workflows\/deploy-preview\.yml"/);
  assert.match(preview, /git merge-base --is-ancestor "\$\{candidate_sha\}" "\$\{SHA\}"/);
  assert.match(preview, /git diff --name-only -z "\$\{baseline\}" "\$\{SHA\}"/);
  assert.match(preview, /PREVIEW_LIVEPEER_BRIDGE_ENABLED: "false"/);
  assert.match(preview, /v2_stream:\n +description: .*\n +type: boolean\n +default: false/);
  assert.ok(preview.includes("if: matrix.target == 'preview' && inputs.v2_stream\n        run: node scripts/preview-v2.mjs"));
  assert.ok(preview.includes("PREVIEW_V2_STREAM: ${{ inputs.v2_stream }}"));
  assert.doesNotMatch(promote, /PREVIEW_V2_STREAM|inputs.v2_stream/);
  assert.match(
    preview,
    /if \[\[ "\$\{baseline\}" == "\$\{SHA\}" \]\] \\\s+&& \[\[ "\$\{PREVIEW_OPERATOR_OUTBOX_ARCHIVE_ENABLED\}" == "false" \]\]; then\s+deploy=true\s+echo "Explicit closed Preview redeploy requested for current main \$\{SHA\}\."\s+elif \[\[ -z "\$\{baseline\}" \]\]; then/,
  );
  assert.match(preview, /apps\/web\/\*\|workers\/stream-bridge\/\*\|read-model\/\*/);
  assert.match(preview, /contracts\/\*\|docs\/\*/);
  assert.match(preview, /cloudflare-release\.mjs write-bridge-wrangler/);
  assert.match(preview, /cloudflare-release\.mjs write-read-model-wrangler/);
  assert.match(preview, /--read-model "\$\{RUNNER_TEMP\}\/release\/read-model\.tar\.gz"/);
  assert.doesNotMatch(preview, /PREVIEW_(MULTI_CREATOR_UPLOAD|SPONSORED_UPLOAD|PLAYBACK_V2)_CANARY_ENABLED/);
  assert.doesNotMatch(preview, /secrets\.PREVIEW_(?:LIVEPEER|CREATOR_FEE_QUOTE|NEAR_SPONSOR)/);
  for (const name of [
    "PREVIEW_NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1",
    "PREVIEW_NEXT_PUBLIC_ENABLE_PLAYBACK_AUTHORIZER_V2",
    "PREVIEW_LIVEPEER_PLAYBACK_ISSUANCE_ENABLED",
    "PREVIEW_LIVEPEER_PLAYBACK_V2_ENABLED",
    "PREVIEW_LIVEPEER_NEW_UPLOADS_ENABLED",
    "PREVIEW_LIVEPEER_PROVIDER_MUTATIONS_ENABLED",
    "PREVIEW_OPERATOR_OUTBOX_ARCHIVE_ENABLED",
  ]) assert.ok(preview.includes(name + ': "false"'));
  assert.doesNotMatch(promote, /PREVIEW_MULTI_CREATOR_UPLOAD_CANARY_ENABLED/);
  assert.doesNotMatch(promote, /PREVIEW_PLAYBACK_V2_CANARY_ENABLED/);
  assert.match(preview, /PRODUCTION_OPERATOR_OUTBOX_ARCHIVE_ENABLED: "false"/);
  assert.match(preview, /PRODUCTION_LIVEPEER_OPERATOR_JOB_ID: ""/);
  for (const name of [
    "PRODUCTION_NEXT_PUBLIC_ENABLE_SPONSORED_LIVEPEER_UPLOADS",
    "PRODUCTION_LIVEPEER_SPONSORED_UPLOADS_ENABLED",
    "PRODUCTION_LIVEPEER_SPONSOR_RELAYER_MUTATIONS_ENABLED",
  ]) assert.match(preview, new RegExp(`${name}: "false"`));
  assert.doesNotMatch(promote, /SPONSORED_UPLOAD_CANARY|NEAR_SPONSOR_RELAYER_PRIVATE_KEY/);
  assert.doesNotMatch(preview, /cp workers\/stream-bridge\/wrangler\.toml/);
});

test("config emits only canonical public values", () => {
  const root = mkdtempSync(join(tmpdir(), "youtick-release-config-"));
  const output = join(root, "preview-config.json");
  const secret = "do-not-publish-this-secret";
  const env = {
    ...publicEnv("preview"),
    PREVIEW_LIVEPEER_API_KEY: secret,
    PREVIEW_NEAR_RPC_URL: "https://secret-rpc.invalid/token",
  };

  assertSuccess(run(["config", "--environment", "preview", "--output", output], env));
  const text = readFileSync(output, "utf8");
  const config = JSON.parse(text);
  assert.equal(config.targets.web.worker, "youtick-web-preview");
  assert.equal(config.targets.bridge.domain, "bridge-preview.youtick.net");
  assert.equal(
    config.web.NEXT_PUBLIC_MARKET_CONTRACT_ID,
    "lp-arch-market-v2-260809.youtick-dev-v3.testnet",
  );
  assert.equal(
    config.bridge.ACCESS_CONTRACT_ID,
    "lp-arch-access-v2-260809.youtick-dev-v3.testnet",
  );
  assert.equal(config.web.NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1, "false");
  assert.equal(config.web.NEXT_PUBLIC_ENABLE_PLAYBACK_AUTHORIZER_V2, "false");
  assert.equal(config.web.NEXT_PUBLIC_ENABLE_PLAYBACK_SHADOW_V2, "false");
  assert.equal(config.web.NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL, "false");
  assert.equal(config.bridge.LIVEPEER_BRIDGE_ENABLED, "false");
  assert.equal(config.bridge.LIVEPEER_NEW_UPLOADS_ENABLED, "false");
  assert.equal(config.bridge.LIVEPEER_PLAYBACK_ISSUANCE_ENABLED, "false");
  assert.equal(config.bridge.LIVEPEER_PLAYBACK_V2_ENABLED, "false");
  assert.equal(config.bridge.LIVEPEER_PLAYBACK_SHADOW_V2_ENABLED, "false");
  assert.equal(config.bridge.LIVEPEER_WEBHOOK_QUEUE_ENABLED, "false");
  assert.equal(config.bridge.LIVEPEER_PROVIDER_MUTATIONS_ENABLED, "false");
  assert.equal(config.bridge.LIVEPEER_OPERATOR_MUTATIONS_ENABLED, "false");
  assert.equal(config.bridge.LIVEPEER_OPERATOR_JOB_ID, "");
  assert.equal(config.bridge.UPLOAD_JOB_ARCHIVE_ENABLED, "false");
  assert.equal(config.bridge.OPERATOR_OUTBOX_ARCHIVE_ENABLED, "false");
  assert.equal(config.web.NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE, "off");
  assert.equal(text, `${JSON.stringify(config, null, 2)}\n`);
  assert.doesNotMatch(text, /API_KEY|NEAR_RPC_URL|secret-rpc/);
  assert.ok(!text.includes(secret));
  assert.ok(!text.includes(createHash("sha256").update(secret).digest("hex")));
});

const FORM_SITE_KEYS = [
  "NEXT_PUBLIC_CREATOR_APPLICATION_TURNSTILE_SITE_KEY",
  "NEXT_PUBLIC_CONTENT_REPORT_TURNSTILE_SITE_KEY",
  "NEXT_PUBLIC_OPENING_NOTICE_TURNSTILE_SITE_KEY",
];
const SITE_KEY = "0x4AAAAAAAexampleSiteKey0";

test("config carries the form site keys, empty unless a variable sets them", () => {
  const root = mkdtempSync(join(tmpdir(), "youtick-release-forms-"));
  for (const environment of ["preview", "production"]) {
    const prefix = environment.toUpperCase();
    const closed = join(root, `${environment}-closed.json`);
    const unset = publicEnv(environment);
    for (const key of FORM_SITE_KEYS) delete unset[`${prefix}_${key}`];
    assertSuccess(run(["config", "--environment", environment, "--output", closed], unset));
    const closedWeb = JSON.parse(readFileSync(closed, "utf8")).web;
    for (const key of FORM_SITE_KEYS) assert.equal(closedWeb[key], "", `${environment} ${key}`);

    // Each form has its own switch: one key may be set while the others stay empty.
    const open = join(root, `${environment}-open.json`);
    assertSuccess(run(["config", "--environment", environment, "--output", open], {
      ...publicEnv(environment),
      [`${prefix}_NEXT_PUBLIC_OPENING_NOTICE_TURNSTILE_SITE_KEY`]: SITE_KEY,
    }));
    const openWeb = JSON.parse(readFileSync(open, "utf8")).web;
    assert.equal(openWeb.NEXT_PUBLIC_OPENING_NOTICE_TURNSTILE_SITE_KEY, SITE_KEY);
    assert.equal(openWeb.NEXT_PUBLIC_CREATOR_APPLICATION_TURNSTILE_SITE_KEY, "");
    assert.equal(openWeb.NEXT_PUBLIC_CONTENT_REPORT_TURNSTILE_SITE_KEY, "");
  }
});

test("config rejects form site keys that are not real Turnstile site keys", async (t) => {
  const cases = {
    "always-pass test key": "1x00000000000000000000AA",
    "always-block test key": "2x00000000000000000000AB",
    "forced-challenge test key": "3x00000000000000000000FF",
    "a secret key pasted by mistake": "0x4AAAAAAAexampleSecretKeyThatIsLongerThanASiteKeyEver12345",
    "free text": "turnstile",
  };
  for (const [name, value] of Object.entries(cases)) {
    await t.test(name, () => {
      for (const key of FORM_SITE_KEYS) {
        const result = run(
          ["config", "--environment", "production", "--output", join(tmpdir(), "unused-config.json")],
          { ...publicEnv("production"), [`PRODUCTION_${key}`]: value },
        );
        assert.notEqual(result.status, 0, key);
        assert.match(result.stderr, new RegExp(`PRODUCTION_${key} must be a Turnstile site key`));
      }
    });
  }
});

test("public-testnet never carries a form site key", () => {
  for (const key of FORM_SITE_KEYS) {
    const result = run(
      ["config", "--environment", "public-testnet", "--output", join(tmpdir(), "unused-config.json")],
      { ...publicEnv("public-testnet"), [`PUBLIC_TESTNET_${key}`]: SITE_KEY },
    );
    assert.notEqual(result.status, 0, key);
    assert.match(result.stderr, /public_testnet_form_site_key_forbidden/);
  }
});

test("only the deploy step of each release workflow receives the forms secret", () => {
  for (const name of ["deploy-preview.yml", "promote-production.yml"]) {
    const workflow = readFileSync(join(REPO_ROOT, ".github/workflows", name), "utf8");
    const uses = workflow.split("\n").filter((line) => line.includes("FORMS_TURNSTILE_SECRET"));
    assert.deepEqual(uses, ["          FORMS_TURNSTILE_SECRET: ${{ secrets.FORMS_TURNSTILE_SECRET }}"], name);
    const step = workflow.slice(0, workflow.indexOf(uses[0])).lastIndexOf("      - ");
    const stepText = workflow.slice(step, workflow.indexOf(uses[0]));
    assert.match(stepText, /name: Upload, smoke/, name);
    assert.match(stepText, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/, name);
  }
});

test("release workflows pass the form site keys to the config step", () => {
  const preview = readFileSync(join(REPO_ROOT, ".github/workflows/deploy-preview.yml"), "utf8");
  const promote = readFileSync(join(REPO_ROOT, ".github/workflows/promote-production.yml"), "utf8");
  for (const key of FORM_SITE_KEYS) {
    for (const prefix of ["PREVIEW", "PRODUCTION"]) {
      const line = `  ${prefix}_${key}: \${{ vars.${prefix}_${key} }}\n`;
      assert.ok(preview.includes(line), `deploy-preview ${prefix}_${key}`);
      assert.ok(promote.includes(line), `promote-production ${prefix}_${key}`);
    }
  }
});

test("config rejects placeholders and enforces release flag policy", async (t) => {
  await t.test("noncanonical Preview contract IDs", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_MARKET_CONTRACT_ID = "ytlp-pv-market-32a01cc.testnet";
    env.PREVIEW_MARKET_CONTRACT_ID = "ytlp-pv-market-32a01cc.testnet";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PREVIEW_MARKET_CONTRACT_ID must be exactly lp-arch-market-v2-260809/);
  });

  await t.test("placeholder", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_MARKET_CONTRACT_ID = "<replace-with-market-contract>";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /placeholder/);
  });

  await t.test("generic contract ID", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_MARKET_CONTRACT_ID = "market.testnet";
    env.PREVIEW_MARKET_CONTRACT_ID = "market.testnet";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /placeholder/);
  });

  await t.test("example value", () => {
    const env = publicEnv("preview");
    env.PREVIEW_LIVEPEER_JWT_ISSUER = "https://issuer.example.com";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /placeholder/);
  });

  await t.test("generic provider value", () => {
    const env = publicEnv("preview");
    env.PREVIEW_LIVEPEER_PROJECT_ID = "example";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /placeholder/);
  });

  await t.test("generic account value", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_MARKET_CONTRACT_ID = "example.testnet";
    env.PREVIEW_MARKET_CONTRACT_ID = "example.testnet";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /placeholder/);
  });

  await t.test("true feature flag", () => {
    const env = publicEnv("production");
    env.PRODUCTION_LIVEPEER_BRIDGE_ENABLED = "true";
    const result = run(
      ["config", "--environment", "production", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /exactly false/);
  });

  for (const flag of [
    "NEXT_PUBLIC_ENABLE_SPONSORED_LIVEPEER_UPLOADS",
    "LIVEPEER_SPONSORED_UPLOADS_ENABLED",
    "LIVEPEER_SPONSOR_RELAYER_MUTATIONS_ENABLED",
  ]) {
    await t.test(`true ${flag}`, () => {
      const env = publicEnv("preview");
      env[`PREVIEW_${flag}`] = "true";
      const result = run(
        ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
        env,
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /sponsor canary flags must be all false or all true/);
    });
  }

  await t.test("complete Preview sponsored upload canary packet", () => {
    const output = join(tmpdir(), "preview-sponsored-upload-config.json");
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1 = "true";
    env.PREVIEW_LIVEPEER_BRIDGE_ENABLED = "true";
    env.PREVIEW_LIVEPEER_NEW_UPLOADS_ENABLED = "true";
    env.PREVIEW_LIVEPEER_PROVIDER_MUTATIONS_ENABLED = "true";
    env.PREVIEW_LIVEPEER_OPERATOR_MUTATIONS_ENABLED = "true";
    env.PREVIEW_NEXT_PUBLIC_ENABLE_SPONSORED_LIVEPEER_UPLOADS = "true";
    env.PREVIEW_LIVEPEER_SPONSORED_UPLOADS_ENABLED = "true";
    env.PREVIEW_LIVEPEER_SPONSOR_RELAYER_MUTATIONS_ENABLED = "true";
    env.PREVIEW_NEAR_SPONSOR_RELAYER_ACCOUNT_ID = "sponsor-relayer.testnet";
    env.PREVIEW_NEAR_SPONSOR_RELAYER_KEY_EPOCH = "1";
    env.PREVIEW_LIVEPEER_CREATOR_ALLOWLIST = "creator-one.testnet";
    env.PREVIEW_LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS = "20000000";
    env.PREVIEW_LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS = "2000000";
    let result = run(["config", "--environment", "preview", "--output", output], env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /exact operator job/);
    env.PREVIEW_LIVEPEER_OPERATOR_JOB_ID = "job-recovery";
    result = run(["config", "--environment", "preview", "--output", output], env);
    assertSuccess(result);
    const config = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(config.web.NEXT_PUBLIC_ENABLE_SPONSORED_LIVEPEER_UPLOADS, "true");
    assert.equal(config.bridge.LIVEPEER_SPONSORED_UPLOADS_ENABLED, "true");
    assert.equal(config.bridge.LIVEPEER_SPONSOR_RELAYER_MUTATIONS_ENABLED, "true");
    assert.equal(config.bridge.LIVEPEER_OPERATOR_MUTATIONS_ENABLED, "true");
    assert.equal(config.bridge.LIVEPEER_OPERATOR_JOB_ID, "job-recovery");
    assert.equal(config.bridge.NEAR_SPONSOR_RELAYER_ACCOUNT_ID, "sponsor-relayer.testnet");
    assert.equal(config.bridge.NEAR_SPONSOR_RELAYER_KEY_EPOCH, "1");
  });

  await t.test("combined Preview public beta accepts two creators or wildcard", () => {
    const output = join(tmpdir(), "preview-public-beta-config.json");
    const env = publicEnv("preview");
    for (const flag of [
      "NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1",
      "NEXT_PUBLIC_ENABLE_SPONSORED_LIVEPEER_UPLOADS",
      "NEXT_PUBLIC_ENABLE_PLAYBACK_AUTHORIZER_V2",
      "LIVEPEER_BRIDGE_ENABLED",
      "LIVEPEER_NEW_UPLOADS_ENABLED",
      "LIVEPEER_PLAYBACK_ISSUANCE_ENABLED",
      "LIVEPEER_PLAYBACK_V2_ENABLED",
      "LIVEPEER_PROVIDER_MUTATIONS_ENABLED",
      "LIVEPEER_OPERATOR_MUTATIONS_ENABLED",
      "LIVEPEER_SPONSORED_UPLOADS_ENABLED",
      "LIVEPEER_SPONSOR_RELAYER_MUTATIONS_ENABLED",
    ]) env[`PREVIEW_${flag}`] = "true";
    env.PREVIEW_NEAR_SPONSOR_RELAYER_ACCOUNT_ID = "sponsor-relayer.testnet";
    env.PREVIEW_NEAR_SPONSOR_RELAYER_KEY_EPOCH = "1";
    env.PREVIEW_LIVEPEER_CREATOR_ALLOWLIST = "creator-one.testnet,creator-two.testnet";
    env.PREVIEW_LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS = "20000000";
    env.PREVIEW_LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS = "2000000";

    assertSuccess(run(["config", "--environment", "preview", "--output", output], env));
    let config = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(config.bridge.LIVEPEER_OPERATOR_JOB_ID, "");
    assert.equal(config.bridge.LIVEPEER_CREATOR_ALLOWLIST, "creator-one.testnet,creator-two.testnet");

    env.PREVIEW_LIVEPEER_CREATOR_ALLOWLIST = "*";
    assertSuccess(run(["config", "--environment", "preview", "--output", output], env));
    config = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(config.bridge.LIVEPEER_CREATOR_ALLOWLIST, "*");

    env.PREVIEW_LIVEPEER_OPERATOR_JOB_ID = "job-recovery";
    const invalid = run(["config", "--environment", "preview", "--output", output], env);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /empty operator job/);
  });

  await t.test("operator job outside sponsored Preview", () => {
    for (const environment of ["preview", "production"]) {
      const env = publicEnv(environment);
      env[`${environment.toUpperCase()}_LIVEPEER_OPERATOR_JOB_ID`] = "job-recovery";
      const result = run(
        ["config", "--environment", environment, "--output", join(tmpdir(), "unused-config.json")],
        env,
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /must be empty outside sponsored Preview/);
    }
  });

  await t.test("Production wildcard creator allowlist", () => {
    const env = publicEnv("production");
    env.PRODUCTION_LIVEPEER_CREATOR_ALLOWLIST = "*";
    const result = run(
      ["config", "--environment", "production", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /restricted to the Preview public beta/);
  });

  await t.test("Preview derived read model at its exact origin", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL = "true";
    env.PREVIEW_NEXT_PUBLIC_MARKET_READ_MODEL_URL = "https://read-preview.youtick.net";
    const output = join(tmpdir(), "preview-read-model-config.json");
    const result = run(["config", "--environment", "preview", "--output", output], env);
    assertSuccess(result);
    const config = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(config.web.NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL, "true");
    assert.equal(config.web.NEXT_PUBLIC_MARKET_READ_MODEL_URL, "https://read-preview.youtick.net");
  });

  await t.test("Preview derived read model at another origin", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL = "true";
    env.PREVIEW_NEXT_PUBLIC_MARKET_READ_MODEL_URL = "https://other.youtick.net";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must be exactly https:\/\/read-preview\.youtick\.net/);
  });

  await t.test("Production derived read model", () => {
    const env = publicEnv("production");
    env.PRODUCTION_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL = "true";
    env.PRODUCTION_NEXT_PUBLIC_MARKET_READ_MODEL_URL = "https://read-preview.youtick.net";
    const result = run(
      ["config", "--environment", "production", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PRODUCTION_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL must be exactly false/);
  });

  await t.test("true upload archive flag", () => {
    const env = publicEnv("preview");
    env.PREVIEW_UPLOAD_JOB_ARCHIVE_ENABLED = "true";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /exactly false/);
  });

  await t.test("partial Preview upload canary flags", () => {
    const env = publicEnv("preview");
    env.PREVIEW_LIVEPEER_NEW_UPLOADS_ENABLED = "true";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /closed, canary, or combined public-beta packet/);
  });

  for (const flag of [
    "NEXT_PUBLIC_ENABLE_PLAYBACK_SHADOW_V2",
    "LIVEPEER_PLAYBACK_SHADOW_V2_ENABLED",
    "LIVEPEER_WEBHOOK_QUEUE_ENABLED",
  ]) {
    await t.test(`true ${flag}`, () => {
      const env = publicEnv("preview");
      env[`PREVIEW_${flag}`] = "true";
      const result = run(
        ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
        env,
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /exactly false/);
    });
  }

  await t.test("partial Preview playback canary packet", () => {
    const env = publicEnv("preview");
    env.PREVIEW_LIVEPEER_PLAYBACK_ISSUANCE_ENABLED = "true";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /closed, canary, or combined public-beta packet/);
  });

  await t.test("complete Preview playback canary packet", () => {
    const output = join(tmpdir(), "preview-playback-v2-config.json");
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1 = "true";
    env.PREVIEW_NEXT_PUBLIC_ENABLE_PLAYBACK_AUTHORIZER_V2 = "true";
    env.PREVIEW_LIVEPEER_BRIDGE_ENABLED = "true";
    env.PREVIEW_LIVEPEER_PLAYBACK_ISSUANCE_ENABLED = "true";
    env.PREVIEW_LIVEPEER_PLAYBACK_V2_ENABLED = "true";
    const result = run(["config", "--environment", "preview", "--output", output], env);
    assertSuccess(result);
    const config = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(config.web.NEXT_PUBLIC_ENABLE_PLAYBACK_AUTHORIZER_V2, "true");
    assert.equal(config.bridge.LIVEPEER_PLAYBACK_ISSUANCE_ENABLED, "true");
    assert.equal(config.bridge.LIVEPEER_PLAYBACK_V2_ENABLED, "true");
    assert.equal(config.bridge.LIVEPEER_NEW_UPLOADS_ENABLED, "false");
    assert.equal(config.bridge.LIVEPEER_PROVIDER_MUTATIONS_ENABLED, "false");
  });

  await t.test("Preview playback canary rejects upload mutations", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1 = "true";
    env.PREVIEW_NEXT_PUBLIC_ENABLE_PLAYBACK_AUTHORIZER_V2 = "true";
    env.PREVIEW_LIVEPEER_BRIDGE_ENABLED = "true";
    env.PREVIEW_LIVEPEER_NEW_UPLOADS_ENABLED = "true";
    env.PREVIEW_LIVEPEER_PROVIDER_MUTATIONS_ENABLED = "true";
    env.PREVIEW_LIVEPEER_PLAYBACK_ISSUANCE_ENABLED = "true";
    env.PREVIEW_LIVEPEER_PLAYBACK_V2_ENABLED = "true";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /distinct testnet creators/);
  });

  await t.test("Production playback canary packet", () => {
    const env = publicEnv("production");
    env.PRODUCTION_NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1 = "true";
    env.PRODUCTION_NEXT_PUBLIC_ENABLE_PLAYBACK_AUTHORIZER_V2 = "true";
    env.PRODUCTION_LIVEPEER_BRIDGE_ENABLED = "true";
    env.PRODUCTION_LIVEPEER_PLAYBACK_ISSUANCE_ENABLED = "true";
    env.PRODUCTION_LIVEPEER_PLAYBACK_V2_ENABLED = "true";
    const result = run(
      ["config", "--environment", "production", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PRODUCTION Livepeer canary flags must be exactly false/);
  });

  await t.test("partial Preview provider-mutation flag", () => {
    const env = publicEnv("preview");
    env.PREVIEW_LIVEPEER_PROVIDER_MUTATIONS_ENABLED = "true";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /closed, canary, or combined public-beta packet/);
  });

  await t.test("complete Preview multi-creator upload canary packet", () => {
    const output = join(tmpdir(), "preview-multi-creator-upload-config.json");
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1 = "true";
    env.PREVIEW_LIVEPEER_BRIDGE_ENABLED = "true";
    env.PREVIEW_LIVEPEER_NEW_UPLOADS_ENABLED = "true";
    env.PREVIEW_LIVEPEER_PROVIDER_MUTATIONS_ENABLED = "true";
    env.PREVIEW_LIVEPEER_CREATOR_ALLOWLIST = "creator-one.testnet,creator-two.testnet";
    env.PREVIEW_LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS = "20000000";
    env.PREVIEW_LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS = "2000000";
    const result = run(["config", "--environment", "preview", "--output", output], env);
    assertSuccess(result);
    const config = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(config.web.NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1, "true");
    assert.equal(config.bridge.LIVEPEER_BRIDGE_ENABLED, "true");
    assert.equal(config.bridge.LIVEPEER_NEW_UPLOADS_ENABLED, "true");
    assert.equal(config.bridge.LIVEPEER_PROVIDER_MUTATIONS_ENABLED, "true");
  });

  await t.test("Preview upload canary rejects one creator", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1 = "true";
    env.PREVIEW_LIVEPEER_BRIDGE_ENABLED = "true";
    env.PREVIEW_LIVEPEER_NEW_UPLOADS_ENABLED = "true";
    env.PREVIEW_LIVEPEER_PROVIDER_MUTATIONS_ENABLED = "true";
    env.PREVIEW_LIVEPEER_CREATOR_ALLOWLIST = "creator-one.testnet";
    env.PREVIEW_LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS = "20000000";
    env.PREVIEW_LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS = "2000000";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /requires exactly two distinct testnet creators/);
  });

  for (const [label, name, value, error] of [
    [
      "duplicate creators",
      "PREVIEW_LIVEPEER_CREATOR_ALLOWLIST",
      "creator-one.testnet,creator-one.testnet",
      /requires exactly two distinct testnet creators/,
    ],
    [
      "wrong monthly budget",
      "PREVIEW_LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS",
      "20000001",
      /monthly budget must be exactly 20000000/,
    ],
    [
      "wrong job reservation",
      "PREVIEW_LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS",
      "2000001",
      /job reservation must be exactly 2000000/,
    ],
  ]) {
    await t.test(`Preview upload canary rejects ${label}`, () => {
      const env = publicEnv("preview");
      env.PREVIEW_NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1 = "true";
      env.PREVIEW_LIVEPEER_BRIDGE_ENABLED = "true";
      env.PREVIEW_LIVEPEER_NEW_UPLOADS_ENABLED = "true";
      env.PREVIEW_LIVEPEER_PROVIDER_MUTATIONS_ENABLED = "true";
      env.PREVIEW_LIVEPEER_CREATOR_ALLOWLIST = "creator-one.testnet,creator-two.testnet";
      env.PREVIEW_LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS = "20000000";
      env.PREVIEW_LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS = "2000000";
      env[name] = value;
      const result = run(
        ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
        env,
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, error);
    });
  }

  await t.test("true operator-mutation flag", () => {
    const env = publicEnv("preview");
    env.PREVIEW_LIVEPEER_OPERATOR_MUTATIONS_ENABLED = "true";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /sponsor canary flags must be all false or all true/);
  });

  await t.test("true Production operator-mutation flag", () => {
    const env = publicEnv("production");
    env.PRODUCTION_LIVEPEER_OPERATOR_MUTATIONS_ENABLED = "true";
    const result = run(
      ["config", "--environment", "production", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PRODUCTION sponsor canary flags must be exactly false/);
  });

  await t.test("true Preview operator archive flag", () => {
    const output = join(tmpdir(), "preview-operator-archive-config.json");
    const env = publicEnv("preview");
    env.PREVIEW_OPERATOR_OUTBOX_ARCHIVE_ENABLED = "true";
    const result = run(
      ["config", "--environment", "preview", "--output", output],
      env,
    );
    assertSuccess(result);
    const config = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(config.bridge.OPERATOR_OUTBOX_ARCHIVE_ENABLED, "true");
  });

  await t.test("true Production operator archive flag", () => {
    const env = publicEnv("production");
    env.PRODUCTION_OPERATOR_OUTBOX_ARCHIVE_ENABLED = "true";
    const result = run(
      ["config", "--environment", "production", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /exactly false/);
  });

  await t.test("production payment preview mode", () => {
    const env = publicEnv("production");
    env.PRODUCTION_NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE = "preview";
    env.PRODUCTION_MULTI_ASSET_PAYMENTS_MODE = "preview";
    env.PRODUCTION_MULTI_ASSET_PAYMENT_ASSET_IDS = "nep141:wrap.near";
    const result = run(
      ["config", "--environment", "production", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /mode is not allowed/);
  });

  await t.test("preview payment mode without assets", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE = "preview";
    env.PREVIEW_MULTI_ASSET_PAYMENTS_MODE = "preview";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ASSET_IDS is required/);
  });

  await t.test("valid mainnet dry-quote preview", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE = "preview";
    env.PREVIEW_MULTI_ASSET_PAYMENTS_MODE = "preview";
    env.PREVIEW_NEXT_PUBLIC_NEAR_NETWORK = "mainnet";
    env.PREVIEW_NEAR_NETWORK = "mainnet";
    env.PREVIEW_NEXT_PUBLIC_USDC_CONTRACT_ID =
      "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    env.PREVIEW_MULTI_ASSET_PAYMENT_ASSET_IDS =
      "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near";
    assertSuccess(run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "payment-preview.json")],
      env,
    ));
  });

  await t.test("payment preview on testnet", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE = "preview";
    env.PREVIEW_MULTI_ASSET_PAYMENTS_MODE = "preview";
    env.PREVIEW_MULTI_ASSET_PAYMENT_ASSET_IDS = "nep141:wrap.near";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /require mainnet/);
  });

  await t.test("unsupported payment asset", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE = "preview";
    env.PREVIEW_MULTI_ASSET_PAYMENTS_MODE = "preview";
    env.PREVIEW_MULTI_ASSET_PAYMENT_ASSET_IDS = "nep141:unknown.near";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /supported canonical IDs/);
  });

  await t.test("public target", () => {
    const env = publicEnv("preview");
    env.PREVIEW_NEXT_PUBLIC_APP_URL = "https://youtick.net";
    env.PREVIEW_ALLOWED_ORIGINS = "https://youtick.net";
    env.PREVIEW_LIVEPEER_JWT_ISSUER = "https://youtick.net";
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not an allowed dark-release target/);
  });
});

test("config rejects invalid networks and unsafe environment text", async (t) => {
  await t.test("missing payment gas reserve while quote creation is off", () => {
    const env = publicEnv("preview");
    delete env.PREVIEW_NEXT_PUBLIC_PAYMENT_GAS_RESERVE_YOCTO;
    const result = run(
      ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
      env,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PREVIEW_NEXT_PUBLIC_PAYMENT_GAS_RESERVE_YOCTO must not be empty/);
  });

  for (const name of ["PREVIEW_NEXT_PUBLIC_NEAR_NETWORK", "PREVIEW_NEAR_NETWORK"]) {
    await t.test(`${name} outside the exact allowlist`, () => {
      const env = publicEnv("preview");
      env[name] = "betanet";
      const result = run(
        ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
        env,
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /must be exactly testnet or mainnet/);
    });
  }

  for (const [label, name, value, error] of [
    ["leading whitespace", "PREVIEW_LIVEPEER_PROJECT_ID", " project-123", /leading or trailing whitespace/],
    ["trailing whitespace", "PREVIEW_LIVEPEER_CREATOR_ALLOWLIST", "creator.testnet ", /leading or trailing whitespace/],
    ["control character", "PREVIEW_LIVEPEER_PROJECT_ID", "project\t123", /control characters/],
  ]) {
    await t.test(label, () => {
      const env = publicEnv("preview");
      env[name] = value;
      const result = run(
        ["config", "--environment", "preview", "--output", join(tmpdir(), "unused-config.json")],
        env,
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, error);
    });
  }

  await t.test("empty optional value remains valid", () => {
    const env = publicEnv("preview");
    env.PREVIEW_LIVEPEER_CREATOR_ALLOWLIST = "";
    assertSuccess(
      run(["config", "--environment", "preview", "--output", join(tmpdir(), "empty-optional.json")], env),
    );
  });
});

test("manifest verification detects tampering and SHA mismatch", async (t) => {
  await t.test("valid release", () => {
    const release = makeRelease();
    assertSuccess(
      run([
        "verify",
        "--artifact-dir",
        release.artifactDir,
        "--sha",
        SHA,
        "--web-lock",
        release.webLock,
        "--bridge-lock",
        release.bridgeLock,
      ]),
    );
    const manifest = JSON.parse(readFileSync(join(release.artifactDir, "manifest.json"), "utf8"));
    assert.equal(manifest.sha, SHA);
    assert.equal(manifest.lockfiles.web.path, "apps/web/package-lock.json");
    assert.equal(manifest.lockfiles.bridge.path, "workers/stream-bridge/package-lock.json");
    assert.equal(manifest.bundles.bridge.path, "bridge.tar.gz");
    assert.equal(manifest.bundles.readModel.path, "read-model.tar.gz");
  });

  await t.test("a retained manifest requires the original Bridge lock path and bytes", () => {
    const release = makeRelease();
    const file = join(release.artifactDir, "manifest.json");
    const checksums = join(release.artifactDir, "SHA256SUMS");
    const prior = "workers/livepeer-bridge/package-lock.json";
    const text = readFileSync(file, "utf8").replace("workers/stream-bridge/package-lock.json", prior);
    writeFileSync(file, text);
    const hash = createHash("sha256").update(text).digest("hex");
    writeFileSync(checksums, readFileSync(checksums, "utf8").replace(/^[0-9a-f]{64}  manifest\.json$/m, hash + "  manifest.json"));
    const args = ["verify", "--artifact-dir", release.artifactDir, "--sha", SHA, "--web-lock", release.webLock,
      "--bridge-lock", release.bridgeLock];
    assert.notEqual(run(args).status, 0);
    assert.notEqual(run([...args, "--bridge-lock-path", "../other"]).status, 0);
    assertSuccess(run([...args, "--bridge-lock-path", prior]));
    writeFileSync(release.bridgeLock, "different lock");
    assert.notEqual(run([...args, "--bridge-lock-path", prior]).status, 0);
  });

  await t.test("tampered bundle", () => {
    const release = makeRelease();
    writeFileSync(join(release.artifactDir, "bridge.tar.gz"), "tampered\n");
    const result = run([
      "verify",
      "--artifact-dir",
      release.artifactDir,
      "--sha",
      SHA,
      "--web-lock",
      release.webLock,
      "--bridge-lock",
      release.bridgeLock,
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /checksum mismatch/);
  });

  await t.test("wrong requested SHA", () => {
    const release = makeRelease();
    const result = run([
      "verify",
      "--artifact-dir",
      release.artifactDir,
      "--sha",
      "abcdef0123456789abcdef0123456789abcdef01",
      "--web-lock",
      release.webLock,
      "--bridge-lock",
      release.bridgeLock,
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /manifest SHA/);
  });

  await t.test("traversing checksum entry", () => {
    const release = makeRelease();
    const checksumPath = join(release.artifactDir, "SHA256SUMS");
    const checksums = readFileSync(checksumPath, "utf8").replace("bridge.tar.gz", "../bridge.tar.gz");
    writeFileSync(checksumPath, checksums);
    const result = run([
      "verify",
      "--artifact-dir",
      release.artifactDir,
      "--sha",
      SHA,
      "--web-lock",
      release.webLock,
      "--bridge-lock",
      release.bridgeLock,
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /traversing path/);
  });
});

test("public packets build and verify without any Preview or Production artifact", () => {
  const release = makeRelease();
  for (const name of ["preview-config.json", "production-config.json", "web-preview.tar.gz", "web-production.tar.gz"]) unlinkSync(join(release.artifactDir, name));
  const base = join(release.artifactDir, "closed-base.json");
  const config = join(release.artifactDir, "public-testnet-config.json");
  const bundle = join(release.artifactDir, "web-public-testnet.tar.gz");
  assertSuccess(run(["config", "--environment", "public-testnet", "--output", base], {
    ...publicEnv("public-testnet"), PUBLIC_TESTNET_NEAR_SPONSOR_RELAYER_ACCOUNT_ID: "public-relayer.testnet",
    PUBLIC_TESTNET_ALLOWED_ORIGINS: "http://localhost:3000,https://public-testnet.youtick.net",
    PUBLIC_TESTNET_NEAR_SPONSOR_RELAYER_KEY_EPOCH: "1",
    PUBLIC_TESTNET_LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS: "",
    PUBLIC_TESTNET_LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS: "",
  }));
  writeFileSync(bundle, "public bundle\n");
  const args = release.manifestArgs.filter((arg, index, all) => {
    const omitted = ["--web-preview", "--web-production", "--preview-config", "--production-config"];
    return !omitted.includes(arg) && !omitted.includes(all[index - 1]);
  });
  for (const mode of ["closed", "acceptance", "drain"]) {
    assertSuccess(run(["config", "--environment", "public-testnet", "--input", base, "--mode", mode, "--output", config]));
    const packet = JSON.parse(readFileSync(config));
    assert.equal(packet.bridge.ALLOWED_ORIGINS, "http://localhost:3000,https://public-testnet.youtick.net");
    assert.equal(packet.bridge.LIVEPEER_NEW_UPLOADS_ENABLED, String(mode === "acceptance"));
    assert.equal(packet.bridge.LIVEPEER_OPERATOR_MUTATIONS_ENABLED, String(mode !== "closed"));
    assert.equal(packet.bridge.LIVEPEER_PROVIDER_MUTATIONS_ENABLED, String(mode !== "closed"));
    assert.equal(packet.bridge.LIVEPEER_WEBHOOK_QUEUE_ENABLED, String(mode !== "closed"));
    assert.equal(packet.web.NEXT_PUBLIC_ENABLE_PLAYBACK_AUTHORIZER_V2, String(mode !== "closed"));
    assert.equal(packet.bridge.LIVEPEER_CREATOR_ALLOWLIST, "");
    assert.equal(packet.bridge.LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS, "");
    assert.equal(packet.bridge.LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS, "");
    assertSuccess(run([...args, "--environment", "public-testnet", "--public-testnet-config", config, "--web-public-testnet", bundle]));
    const manifest = JSON.parse(readFileSync(join(release.artifactDir, "manifest.json")));
    assert.deepEqual(Object.keys(manifest.targets), ["public-testnet"]);
    assert.deepEqual(Object.keys(manifest.configs), ["public-testnet"]);
    assertSuccess(run(["verify", "--artifact-dir", release.artifactDir, "--sha", SHA,
      "--web-lock", release.webLock, "--bridge-lock", release.bridgeLock]));
    packet.bridge.LIVEPEER_OPERATOR_MUTATIONS_ENABLED = mode === "closed" ? "true" : "false";
    writeFileSync(config, JSON.stringify(packet, null, 2) + "\n");
    assert.notEqual(run([...args, "--environment", "public-testnet", "--public-testnet-config", config, "--web-public-testnet", bundle]).status, 0);
  }
});

test('current catalogue release modes require explicit choice and cannot enable a closed environment', () => {
  const root = mkdtempSync(join(tmpdir(), "youtick-current-catalog-config-"));
  const base = join(root, 'catalog-base.json');
  const output = join(root, 'catalog-config.json');
  assertSuccess(run(['config', '--environment', 'public-testnet', '--output', base], {
    ...publicEnv('public-testnet'), PUBLIC_TESTNET_NEAR_SPONSOR_RELAYER_ACCOUNT_ID: 'public-relayer.testnet',
    PUBLIC_TESTNET_NEAR_SPONSOR_RELAYER_KEY_EPOCH: '1',
    PUBLIC_TESTNET_LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS: '',
    PUBLIC_TESTNET_LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS: '',
  }));
  for (const [mode, worker, web] of [['off', 'false', 'false'], ['shadow', 'true', 'false'], ['current', 'true', 'true']]) {
    const args = ['config', '--environment', 'public-testnet', '--input', base, '--mode', 'acceptance', '--catalog-mode', mode, '--output', output];
    assertSuccess(run(args));
    const config = JSON.parse(readFileSync(output));
    assert.equal(config.bridge.READ_MODEL_CURRENT_CATALOG_ENABLED, worker);
    assert.equal(config.web.NEXT_PUBLIC_ENABLE_CURRENT_CATALOG, web);
    const closed = [...args]; closed[closed.indexOf('acceptance')] = 'closed';
    assert.equal(run(closed).status === 0, mode === 'off');
  }
});

test("V2 Preview pins the new testnet and Stream without enabling the retired Bridge or Production", () => {
  const release = makeRelease();
  const output = join(release.artifactDir, "preview-config.json");
  const args = ["config", "--environment", "preview", "--output", output];
  const env = { ...publicEnv("preview"), PREVIEW_V2_STREAM: "true" };
  assert.equal(JSON.parse(readFileSync(output)).web.NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2, undefined);
  assertSuccess(run(args, env));
  const { web, bridge } = JSON.parse(readFileSync(output));
  assert.equal(web.NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2, "true");
  assert.equal(web.NEXT_PUBLIC_MARKET_CONTRACT_ID, "v2-market-261215.youtick-dev-v3.testnet");
  assert.equal(web.NEXT_PUBLIC_MARKET_V2_CONTRACT_ID, web.NEXT_PUBLIC_MARKET_CONTRACT_ID);
  assert.equal(web.NEXT_PUBLIC_CKD_GATE_ACCOUNT_ID, "v2-ckd-gate-261215.youtick-dev-v3.testnet");
  assert.equal(web.NEXT_PUBLIC_RELAYER_URL, "https://relayer-v2-testnet.youtick.net");
  assert.equal(web.NEXT_PUBLIC_PAYMENT_SERVICE_URL, "https://pay-v2-testnet.youtick.net");
  assert.equal(web.NEXT_PUBLIC_MEDIA_BRIDGE_URL, "https://youtick-livepeer-bridge-v2-testnet.kocoinci.workers.dev");
  assert.equal(web.NEXT_PUBLIC_V2_MEDIA_PROFILE, "stream");
  assert.equal(web.NEXT_PUBLIC_STREAM_CUSTOMER_CODE, "7v4my51gigdqb5jn");
  assert.equal(web.NEXT_PUBLIC_USDC_CONTRACT_ID, "3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af");
  assert.equal(bridge.LIVEPEER_BRIDGE_ENABLED, "false");
  assert.equal(bridge.MARKET_CONTRACT_ID, "lp-arch-market-v2-260809.youtick-dev-v3.testnet");
  assertSuccess(run(release.manifestArgs));
  assertSuccess(run(["verify", "--artifact-dir", release.artifactDir, "--sha", SHA,
    "--web-lock", release.webLock, "--bridge-lock", release.bridgeLock]));
  const packet = JSON.parse(readFileSync(output));
  packet.web.NEXT_PUBLIC_MEDIA_BRIDGE_URL = "https://other.workers.dev";
  writeFileSync(output, JSON.stringify(packet, null, 2) + "\n");
  assert.notEqual(run(release.manifestArgs).status, 0);
  assert.notEqual(run(args, { ...env, PREVIEW_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL: "true",
    PREVIEW_NEXT_PUBLIC_MARKET_READ_MODEL_URL: "https://read-preview.youtick.net" }).status, 0);
  assert.notEqual(run(args, { ...env, PREVIEW_NEXT_PUBLIC_NEAR_NETWORK: "mainnet", PREVIEW_NEAR_NETWORK: "mainnet" }).status, 0);
  assertSuccess(run(["config", "--environment", "production", "--output", output], { ...publicEnv("production"), PREVIEW_V2_STREAM: "true" }));
  assert.equal(JSON.parse(readFileSync(output)).web.NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2, undefined);
});

test("V2 Preview requires a silent NEAR Auth response for the exact origin and the live Stream services", async () => {
  const { checkPreviewV2, PREVIEW_V2_WEB: web } = await import("./preview-v2.mjs");
  const origin = "https://preview.youtick.net";
  const seen = [];
  const fake = async (value, init) => {
    const url = new URL(value);
    seen.push(url.hostname);
    if (url.pathname === "/authorize") {
      assert.equal(init.credentials, "omit");
      assert.equal(url.searchParams.get("prompt"), "none");
      assert.equal(url.searchParams.get("redirect_uri"), origin);
      return new Response(`targetOrigin = "${origin}"; login_required ${url.searchParams.get("state")}`);
    }
    assert.equal(init.headers.Origin, origin);
    const headers = { "Access-Control-Allow-Origin": origin };
    if (init.method === "OPTIONS") return new Response(null, { status: 204, headers });
    return Response.json({ stage: "ENABLED", streamConfigured: true, newUploadReady: true, playbackReady: true,
      marketBinding: { network: "testnet", market: web.NEXT_PUBLIC_MARKET_V2_CONTRACT_ID } }, { headers });
  };
  await assert.rejects(checkPreviewV2(async () => new Response("Callback URL mismatch", { status: 403 })), /near_auth_callback/);
  await assert.rejects(checkPreviewV2(async (url) => new Response(
    `targetOrigin = "${origin}.invalid"; login_required ${url.searchParams.get("state")}`)), /near_auth_callback/);
  await checkPreviewV2(fake, true);
  assert.deepEqual(seen, ["login.testnet.fast-auth.com"]);
  await assert.rejects(checkPreviewV2(async (url, init) => init.method === "GET" && init.headers?.Origin
    ? Response.json({ stage: "ENABLED", streamConfigured: true }) : fake(url, init)), /stream_bridge/);
  await checkPreviewV2(fake);
  for (const endpoint of [web.NEXT_PUBLIC_MEDIA_BRIDGE_URL, web.NEXT_PUBLIC_RELAYER_URL, web.NEXT_PUBLIC_PAYMENT_SERVICE_URL]) {
    assert.ok(seen.includes(new URL(endpoint).hostname));
  }
});
