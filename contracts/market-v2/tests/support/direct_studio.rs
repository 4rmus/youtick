use super::*;
use youtick_market_v2::{CardUploadRequest, MediaJob};

const JOB: &str = "studio-job";
const WALLET: &str = "earnings.testnet";
const EXPIRY: u64 = NOW_MS + DAY_MS;

fn creator_key() -> String {
    v2::near_key(&v2::key("studio-owner"))
}

fn creator_id() -> AccountId {
    account(&sha256_hex(
        format!("youtick.studio.v1|{}", creator_key()).as_bytes(),
    ))
}

fn enable(market: &mut Contract) {
    testing_env!(context("guardian.testnet").build());
    market.pause_new_purchases();
    testing_env!(context("admin.testnet").build());
    market.enable_direct_studio();
    assert_eq!(last_event()["event"], "direct_studio_enabled");
    market.request_new_purchases_unpause();
    market.unpause_new_purchases();
}

fn reserve(market: &mut Contract, id: &str) -> MediaJob {
    operator_env();
    let request = CardUploadRequest {
        creator_id: creator_id(),
        job_id: id.into(),
        title: "Film".into(),
        price_usdc: U128(GROSS),
        expected_source_bytes: U128(1_000_000),
        profile_config_sha256: PROFILE_HASH.into(),
    };
    market.issue_card_upload(request, sha256_hex(id.as_bytes()), U128(500), "USD".into())
}

fn prepared() -> Contract {
    let mut market = contract();
    enable(&mut market);
    reserve(&mut market, JOB);
    market
}

fn approval(id: &str, previous: &str, new_key: &str, expires: u64) -> String {
    v2::sign(
        &v2::key("studio-owner"),
        &[
            "youtick.studio.v1",
            "testnet",
            "market.testnet",
            "activate_card_upload",
            creator_id().as_str(),
            id,
            &sha256_hex(id.as_bytes()),
            previous,
            new_key,
            &expires.to_string(),
        ],
    )
}

fn activate(market: &mut Contract) {
    testing_env!(context("relay.testnet").build());
    let job = market.activate_card_upload(
        JOB.into(),
        creator_key(),
        UPLOAD_KEY.into(),
        U64(EXPIRY),
        approval(JOB, "", UPLOAD_KEY, EXPIRY),
    );
    assert_eq!(job.upload_public_key, UPLOAD_KEY);
    assert_eq!(last_event()["event"], "media_job_upload_key_replaced");
}

fn wallet_context(predecessor: &str, signer: &str, deposit: u128) {
    let mut ctx = context(predecessor);
    ctx.signer_account_id(account(signer));
    ctx.attached_deposit(near_sdk::NearToken::from_yoctonear(deposit));
    testing_env!(ctx.build());
}

fn bind(market: &mut Contract, wallet: &str, expires: u64) {
    let signature = v2::sign(
        &v2::key("studio-owner"),
        &[
            "youtick.studio.v1",
            "testnet",
            "market.testnet",
            "bind_creator_wallet",
            creator_id().as_str(),
            wallet,
            &expires.to_string(),
        ],
    );
    market.bind_creator_wallet(creator_key(), U64(expires), signature);
}

#[test]
fn testnet_only_admin_switch_preserves_prior_card_jobs() {
    let mut market = contract();
    assert!(!market.direct_studio_enabled());
    reserve(&mut market, "legacy");
    testing_env!(context("admin.testnet").build());
    must_fail(|| market.enable_direct_studio());
    testing_env!(context("guardian.testnet").build());
    market.pause_new_purchases();
    must_fail(|| market.enable_direct_studio());
    let mut mainnet = context("admin.testnet");
    mainnet.current_account_id(account("market.near"));
    testing_env!(mainnet.build());
    must_fail(|| market.enable_direct_studio());
    assert!(!market.direct_studio_enabled());
    enable(&mut market);
    assert!(market.direct_studio_enabled());
    assert!(!market.is_direct_studio_job("legacy".into()));
    must_fail(|| {
        market.activate_card_upload(
            "legacy".into(),
            creator_key(),
            UPLOAD_KEY.into(),
            U64(EXPIRY),
            approval("legacy", "", UPLOAD_KEY, EXPIRY),
        );
    });
    testing_env!(context(creator_id().as_str()).build());
    market.replace_upload_key("legacy".into(), UPLOAD_KEY.into(), U64(EXPIRY));
    reserve(&mut market, JOB);
    assert!(market.is_direct_studio_job(JOB.into()));
    testing_env!(context(creator_id().as_str()).build());
    must_fail(|| {
        market.replace_upload_key(JOB.into(), UPLOAD_KEY.into(), U64(EXPIRY));
    });
}

#[test]
fn only_the_creator_can_activate_or_rotate_the_exact_paid_job() {
    let mut market = prepared();
    let other = v2::near_key(&v2::key("other"));
    let valid = approval(JOB, "", UPLOAD_KEY, EXPIRY);
    for (owner, key, expires, signature) in [
        (other.clone(), UPLOAD_KEY, EXPIRY, valid.clone()),
        (creator_key(), other.as_str(), EXPIRY, valid.clone()),
        (creator_key(), UPLOAD_KEY, EXPIRY - 1, valid.clone()),
        (
            creator_key(),
            UPLOAD_KEY,
            EXPIRY,
            approval("other", "", UPLOAD_KEY, EXPIRY),
        ),
        (
            creator_key(),
            UPLOAD_KEY,
            NOW_MS,
            approval(JOB, "", UPLOAD_KEY, NOW_MS),
        ),
        (
            creator_key(),
            UPLOAD_KEY,
            EXPIRY + 1,
            approval(JOB, "", UPLOAD_KEY, EXPIRY + 1),
        ),
    ] {
        must_fail(|| {
            market.activate_card_upload(JOB.into(), owner, key.into(), U64(expires), signature);
        });
    }
    assert!(market
        .get_media_job(JOB.into())
        .unwrap()
        .upload_public_key
        .is_empty());
    activate(&mut market);
    testing_env!(context(creator_id().as_str()).build());
    must_fail(|| {
        market.replace_upload_key(JOB.into(), other.clone(), U64(EXPIRY));
    });
    must_fail(|| {
        market.activate_card_upload(
            JOB.into(),
            creator_key(),
            UPLOAD_KEY.into(),
            U64(EXPIRY),
            valid,
        );
    });
    let second = approval(JOB, UPLOAD_KEY, &other, EXPIRY + 1);
    at("relay.testnet", NOW_MS + 1);
    market.activate_card_upload(
        JOB.into(),
        creator_key(),
        other.clone(),
        U64(EXPIRY + 1),
        second.clone(),
    );
    at("relay.testnet", NOW_MS + 2);
    market.activate_card_upload(
        JOB.into(),
        creator_key(),
        UPLOAD_KEY.into(),
        U64(EXPIRY + 2),
        approval(JOB, &other, UPLOAD_KEY, EXPIRY + 2),
    );
    // Returning to the previous public key must not revive an old signed replacement.
    must_fail(|| {
        market.activate_card_upload(JOB.into(), creator_key(), other, U64(EXPIRY + 1), second);
    });
}

#[test]
fn a_voided_order_cannot_activate_or_enable_publication() {
    let mut market = prepared();
    operator_env();
    market.void_card_upload(JOB.into(), sha256_hex(JOB.as_bytes()), "refund".into());
    testing_env!(context("relay.testnet").build());
    must_fail(|| {
        market.activate_card_upload(
            JOB.into(),
            creator_key(),
            UPLOAD_KEY.into(),
            U64(EXPIRY),
            approval(JOB, "", UPLOAD_KEY, EXPIRY),
        );
    });
    must_fail(|| {
        finalize(
            &mut market,
            JOB,
            1,
            creator_id().as_str(),
            ASSET_HASH,
            "studio_play",
        );
    });
}

#[test]
fn creator_and_wallet_must_approve_once_after_paid_activation() {
    let mut market = prepared();
    let deadline = NOW_MS + 300_000;
    assert!(!market.can_bind_creator_wallet(creator_id()));
    wallet_context(WALLET, WALLET, 1);
    must_fail(|| bind(&mut market, WALLET, deadline));
    activate(&mut market);
    assert!(market.can_bind_creator_wallet(creator_id()));
    testing_env!(context("guardian.testnet").build());
    market.pause_new_purchases();
    assert!(!market.can_bind_creator_wallet(creator_id()));
    wallet_context(WALLET, WALLET, 1);
    must_fail(|| bind(&mut market, WALLET, deadline));
    testing_env!(context("admin.testnet").build());
    market.request_new_purchases_unpause();
    market.unpause_new_purchases();
    for (predecessor, signer, deposit, expiry) in [
        (WALLET, WALLET, 0, deadline),
        (WALLET, "relay.testnet", 1, deadline),
        ("other.testnet", "other.testnet", 1, deadline),
        (WALLET, WALLET, 1, NOW_MS),
        (WALLET, WALLET, 1, deadline + 1),
    ] {
        wallet_context(predecessor, signer, deposit);
        must_fail(|| bind(&mut market, WALLET, expiry));
    }
    assert_eq!(market.get_creator_wallet(creator_id()), None);
    wallet_context(WALLET, WALLET, 1);
    bind(&mut market, WALLET, deadline);
    assert!(!market.can_bind_creator_wallet(creator_id()));
    let event = last_event();
    assert_eq!(event["event"], "creator_wallet_bound");
    assert_eq!(event["data"][0]["account_id"], creator_id().as_str());
    assert_eq!(event["data"][0]["wallet_id"], WALLET);
    must_fail(|| bind(&mut market, WALLET, deadline));
    wallet_context("other.testnet", "other.testnet", 1);
    must_fail(|| bind(&mut market, "other.testnet", deadline));
    assert_eq!(
        market.get_creator_wallet(creator_id()),
        Some(account(WALLET))
    );
}

#[test]
fn direct_card_sales_work_before_linking_but_usdc_requires_immutable_payout() {
    let mut market = prepared();
    activate(&mut market);
    finalize(
        &mut market,
        JOB,
        1,
        creator_id().as_str(),
        ASSET_HASH,
        "studio_play",
    );
    let other = v2::near_key(&v2::key("other"));
    at("relay.testnet", NOW_MS + 1);
    must_fail(|| {
        market.activate_card_upload(
            JOB.into(),
            creator_key(),
            other.clone(),
            U64(EXPIRY + 1),
            approval(JOB, UPLOAD_KEY, &other, EXPIRY + 1),
        );
    });
    operator_env();
    let card = card_sale(JOB, "card-holder", &"4".repeat(64), "500", "USD");
    let issued = issue(&mut market, JOB, &card, "500", "USD");
    assert_eq!(issued.creator_id, creator_id());
    let sale = v2::purchase(JOB, "crypto-holder", GROSS, NOW_MS);
    let transfer = |market: &mut Contract| {
        testing_env!(context(TESTNET_USDC).build());
        match market.ft_on_transfer(account("buyer.testnet"), U128(GROSS), sale.msg.to_string()) {
            PromiseOrValue::Value(value) => value.0,
            _ => panic!("Expected immediate NEP-141 result"),
        }
    };
    assert_eq!(transfer(&mut market), GROSS);
    assert!(market.get_ticket(sale.ticket_id.clone()).is_none());
    assert_eq!(market.get_escrow_balance(), U128(0));
    wallet_context(WALLET, WALLET, 1);
    bind(&mut market, WALLET, NOW_MS + 60_000);
    assert_eq!(transfer(&mut market), 0);
    assert_eq!(
        market
            .get_ticket(sale.ticket_id.clone())
            .unwrap()
            .creator_id,
        creator_id()
    );
    assert_eq!(market.get_escrow_balance(), U128(GROSS));
    assert_eq!(market.get_creator_balance(account(WALLET)), U128(0));
    at("anyone.testnet", NOW_MS + 30 * DAY_MS);
    assert_eq!(
        market.release_expired(vec![sale.ticket_id.clone(), card.ticket_id]),
        1
    );
    assert_eq!(market.release_expired(vec![sale.ticket_id]), 0);
    assert_eq!(market.get_creator_balance(creator_id()), U128(0));
    assert_eq!(market.get_creator_balance(account(WALLET)), U128(CREATOR));
    assert_eq!(market.get_platform_balance(), U128(PLATFORM));
    assert_eq!(market.get_tax_balance(), U128(VAT));
    assert_eq!(market.get_escrow_balance(), U128(0));
}

#[test]
fn a_studio_binding_does_not_redirect_same_id_legacy_escrow() {
    let mut market = contract();
    reserve(&mut market, "legacy");
    testing_env!(context(creator_id().as_str()).build());
    market.replace_upload_key("legacy".into(), UPLOAD_KEY.into(), U64(EXPIRY));
    finalize(
        &mut market,
        "legacy",
        1,
        creator_id().as_str(),
        ASSET_HASH,
        "legacy_play",
    );
    let sale = v2::purchase("legacy", "legacy-holder", GROSS, NOW_MS);
    testing_env!(context(TESTNET_USDC).build());
    assert!(matches!(
        market.ft_on_transfer(account("buyer.testnet"), U128(GROSS), sale.msg.to_string()),
        PromiseOrValue::Value(U128(0))
    ));
    enable(&mut market);
    reserve(&mut market, JOB);
    activate(&mut market);
    wallet_context(WALLET, WALLET, 1);
    bind(&mut market, WALLET, NOW_MS + 60_000);
    at("anyone.testnet", NOW_MS + 30 * DAY_MS);
    assert_eq!(market.release_expired(vec![sale.ticket_id]), 1);
    assert_eq!(market.get_creator_balance(creator_id()), U128(CREATOR));
    assert_eq!(market.get_creator_balance(account(WALLET)), U128(0));
}

#[test]
fn studio_upload_and_binding_keep_the_storage_runway() {
    let mut market = prepared();
    let mut low = context("relay.testnet");
    low.account_balance(near_sdk::NearToken::from_yoctonear(1));
    testing_env!(low.build());
    must_fail(|| {
        market.activate_card_upload(
            JOB.into(),
            creator_key(),
            UPLOAD_KEY.into(),
            U64(EXPIRY),
            approval(JOB, "", UPLOAD_KEY, EXPIRY),
        );
    });
    // The unit host does not revert failed writes. Simulate another successful
    // authorized job before exercising the independent wallet storage guard.
    reserve(&mut market, "second");
    testing_env!(context("relay.testnet").build());
    market.activate_card_upload(
        "second".into(),
        creator_key(),
        UPLOAD_KEY.into(),
        U64(EXPIRY),
        approval("second", "", UPLOAD_KEY, EXPIRY),
    );
    let mut low = context(WALLET);
    low.signer_account_id(account(WALLET))
        .attached_deposit(near_sdk::NearToken::from_yoctonear(1))
        .account_balance(near_sdk::NearToken::from_yoctonear(1));
    testing_env!(low.build());
    must_fail(|| bind(&mut market, WALLET, NOW_MS + 60_000));
}

#[test]
fn scheduled_release_handles_a_full_direct_batch_at_the_bridge_gas_budget() {
    let mut market = prepared();
    activate(&mut market);
    finalize(
        &mut market,
        JOB,
        1,
        creator_id().as_str(),
        ASSET_HASH,
        "studio_play",
    );
    wallet_context(WALLET, WALLET, 1);
    bind(&mut market, WALLET, NOW_MS + 60_000);
    let mut tickets = Vec::new();
    for i in 0..25 {
        testing_env!(context(TESTNET_USDC).build());
        let sale = v2::purchase(JOB, &format!("batch-{i}"), GROSS, NOW_MS);
        assert!(matches!(
            market.ft_on_transfer(account("buyer.testnet"), U128(GROSS), sale.msg.to_string()),
            PromiseOrValue::Value(U128(0))
        ));
        tickets.push(sale.ticket_id);
    }
    let mut bridge = context("bridge.testnet");
    bridge
        .block_timestamp((NOW_MS + 30 * DAY_MS) * 1_000_000)
        .prepaid_gas(near_sdk::Gas::from_tgas(150));
    testing_env!(bridge.build());
    assert_eq!(market.release_expired(tickets), 25);
    assert_eq!(
        market.get_creator_balance(account(WALLET)),
        U128(25 * CREATOR)
    );
    assert_eq!(market.get_escrow_balance(), U128(0));
}

const USDC_JOB: &str = "studio-usdc";
const USDC_TITLE: &str = "İkinci film";
const USDC_BYTES: &str = "10000000001";
const USDC_FEE: u128 = 5_500_000;

fn studio_fee_request(sender: &str) -> serde_json::Value {
    studio_fee_for(sender, "studio-owner", USDC_JOB)
}

fn studio_fee_for(sender: &str, signer: &str, job: &str) -> serde_json::Value {
    let key = v2::near_key(&v2::key("usdc-upload"));
    let signature = v2::sign(
        &v2::key(signer),
        &[
            "youtick.studio.v1",
            "testnet",
            "market.testnet",
            "create_studio_job",
            creator_id().as_str(),
            sender,
            job,
            &sha256_hex(USDC_TITLE.as_bytes()),
            &GROSS.to_string(),
            USDC_BYTES,
            PROFILE,
            PROFILE_HASH,
            &key,
            &EXPIRY.to_string(),
            &USDC_FEE.to_string(),
        ],
    );
    serde_json::json!({
        "action": "create_studio_job",
        "creator_public_key": v2::near_key(&v2::key(signer)),
        "creator_signature": signature,
        "job_id": job,
        "title": USDC_TITLE,
        "price_usdc": GROSS.to_string(),
        "expected_source_bytes": USDC_BYTES,
        "profile_id": PROFILE,
        "profile_config_sha256": PROFILE_HASH,
        "upload_public_key": key,
        "upload_key_expires_at_ms": EXPIRY.to_string()
    })
}

fn studio_payment(
    market: &mut Contract,
    sender: &str,
    amount: u128,
    request: &serde_json::Value,
) -> u128 {
    let PromiseOrValue::Value(unused) =
        market.ft_on_transfer(account(sender), U128(amount), request.to_string())
    else {
        panic!("Expected immediate NEP-141 result")
    };
    unused.0
}

#[test]
fn studio_fee_requires_both_signers_exact_fields_and_no_legacy_fallback() {
    let mut market = prepared();
    activate(&mut market);
    let request = studio_fee_request(WALLET);
    testing_env!(context(TESTNET_USDC).build());
    must_fail(|| {
        studio_payment(&mut market, WALLET, USDC_FEE, &request);
    });
    wallet_context(WALLET, WALLET, 1);
    bind(&mut market, WALLET, NOW_MS + 60_000);
    testing_env!(context("wrong-token.testnet").build());
    must_fail(|| {
        studio_payment(&mut market, WALLET, USDC_FEE, &request);
    });
    testing_env!(context(TESTNET_USDC).build());
    let other = "outsider.testnet";
    must_fail(|| {
        studio_payment(&mut market, other, USDC_FEE, &studio_fee_request(other));
    });
    must_fail(|| {
        studio_payment(&mut market, WALLET, USDC_FEE - 1, &request);
    });
    must_fail(|| {
        studio_payment(&mut market, WALLET, USDC_FEE + 1, &request);
    });
    for (field, value) in [
        ("creator_public_key", v2::near_key(&v2::key("other"))),
        ("creator_signature", approval(JOB, "", UPLOAD_KEY, EXPIRY)),
        ("job_id", "wrong-job".into()),
        ("title", "Another title".into()),
        ("price_usdc", "6000000".into()),
        ("expected_source_bytes", "10000000002".into()),
        ("profile_id", "another-profile".into()),
        ("profile_config_sha256", "0".repeat(64)),
        ("upload_public_key", UPLOAD_KEY.into()),
        ("upload_key_expires_at_ms", (EXPIRY - 1).to_string()),
        ("sponsor_quote", "forbidden".into()),
        ("playback_session", "forbidden".into()),
        ("unknown", "forbidden".into()),
    ] {
        let mut changed = request.clone();
        changed[field] = value.into();
        must_fail(|| {
            studio_payment(&mut market, WALLET, USDC_FEE, &changed);
        });
    }
    let mut legacy = request.clone();
    legacy["action"] = "create_paid_job".into();
    for field in ["creator_public_key", "creator_signature"] {
        legacy.as_object_mut().unwrap().remove(field);
    }
    assert_eq!(
        studio_payment(&mut market, WALLET, USDC_FEE, &legacy),
        USDC_FEE
    );
    must_fail(|| {
        market.create_paid_job(near_request());
    });
    testing_env!(context("guardian.testnet").build());
    market.pause_new_purchases();
    testing_env!(context(TESTNET_USDC).build());
    assert_eq!(
        studio_payment(&mut market, WALLET, USDC_FEE, &request),
        USDC_FEE
    );
    assert_eq!(market.get_platform_balance(), U128(0));
    assert!(market.get_media_job(USDC_JOB.into()).is_none());
    assert!(!market.is_direct_studio_job(USDC_JOB.into()));
}

#[test]
fn studio_usdc_fee_credits_once_and_only_studio_can_replace_the_upload_key() {
    let mut market = prepared();
    activate(&mut market);
    wallet_context(WALLET, WALLET, 1);
    bind(&mut market, WALLET, NOW_MS + 60_000);
    let request = studio_fee_request(WALLET);
    testing_env!(context(TESTNET_USDC).build());
    assert_eq!(studio_payment(&mut market, WALLET, USDC_FEE, &request), 0);
    assert_eq!(last_event()["event"], "media_job_authorized");
    let job = market.get_media_job(USDC_JOB.into()).unwrap();
    assert_eq!(job.creator_id, creator_id());
    assert_eq!(job.fee_asset, FeeAsset::Usdc);
    assert_eq!(job.fee_amount, U128(USDC_FEE));
    assert_eq!(job.fee_quote_hash, None);
    assert_eq!(
        job.upload_public_key,
        request["upload_public_key"].as_str().unwrap()
    );
    assert!(market.is_direct_studio_job(USDC_JOB.into()));
    assert_eq!(
        studio_payment(&mut market, WALLET, USDC_FEE, &request),
        USDC_FEE
    );
    assert_eq!(market.get_platform_balance(), U128(USDC_FEE));
    assert_eq!(market.get_escrow_balance(), U128(0));
    testing_env!(context(creator_id().as_str()).build());
    must_fail(|| {
        market.replace_upload_key(USDC_JOB.into(), UPLOAD_KEY.into(), U64(EXPIRY));
    });
    must_fail(|| {
        market.restart_paid_job(
            USDC_JOB.into(),
            job.expected_source_bytes,
            PROFILE.into(),
            PROFILE_HASH.into(),
        );
    });
    at("relay.testnet", NOW_MS + 1);
    let expiry = EXPIRY + 1;
    must_fail(|| {
        market.activate_card_upload(
            USDC_JOB.into(),
            creator_key(),
            UPLOAD_KEY.into(),
            U64(expiry),
            approval(USDC_JOB, &job.upload_public_key, UPLOAD_KEY, expiry),
        );
    });
    let signature = v2::sign(
        &v2::key("studio-owner"),
        &[
            "youtick.studio.v1",
            "testnet",
            "market.testnet",
            "activate_card_upload",
            creator_id().as_str(),
            USDC_JOB,
            "USDC",
            &job.upload_public_key,
            UPLOAD_KEY,
            &expiry.to_string(),
        ],
    );
    let renewed = market.activate_card_upload(
        USDC_JOB.into(),
        creator_key(),
        UPLOAD_KEY.into(),
        U64(expiry),
        signature,
    );
    assert_eq!(renewed.upload_public_key, UPLOAD_KEY);
    assert_eq!(renewed.generation, 1);
    assert_eq!(last_event()["event"], "media_job_upload_key_replaced");
    at(TESTNET_USDC, EXPIRY + 1);
    assert_eq!(
        studio_payment(&mut market, WALLET, USDC_FEE, &request),
        USDC_FEE
    );
    assert_eq!(market.get_platform_balance(), U128(USDC_FEE));
}

#[test]
fn positional_legacy_transfer_cannot_skip_direct_authorization() {
    let mut market = prepared();
    let legacy = serde_json::json!([
        "create_paid_job",
        null,
        USDC_JOB,
        USDC_TITLE,
        GROSS.to_string(),
        USDC_BYTES,
        PROFILE,
        PROFILE_HASH,
        UPLOAD_KEY,
        EXPIRY.to_string(),
        null,
        null,
        null
    ]);
    testing_env!(context(TESTNET_USDC).build());
    assert_eq!(
        studio_payment(&mut market, WALLET, USDC_FEE, &legacy),
        USDC_FEE
    );
    assert!(market.get_media_job(USDC_JOB.into()).is_none());
}

#[path = "studio_recovery.rs"]
mod studio_recovery;
