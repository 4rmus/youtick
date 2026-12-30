use super::*;

const RECOVERY: &str = "prf-recovery";
const REPLACEMENT: &str = "studio-browser-2";
const DEADLINE: u64 = NOW_MS + 300_000;

fn public(label: &str) -> String {
    v2::near_key(&v2::key(label))
}

fn sign(label: &str, action: &str, args: &[&str]) -> String {
    let mut lines = vec!["youtick.studio.v1", "testnet", "market.testnet", action];
    lines.extend_from_slice(args);
    v2::sign(&v2::key(label), &lines)
}

fn enroll(market: &mut Contract, owner: &str, recovery: &str, expiry: u64) {
    let id = creator_id();
    let creator = creator_key();
    let key = public(RECOVERY);
    let fields = [id.as_str(), &creator, &key, &expiry.to_string()];
    let owner_sig = sign(owner, "enroll_studio_recovery", &fields);
    let recovery_sig = sign(recovery, "enroll_studio_recovery", &fields);
    market.enroll_studio_recovery(creator, key, U64(expiry), owner_sig, recovery_sig);
}

fn protected() -> Contract {
    let mut market = prepared();
    activate(&mut market);
    enroll(&mut market, "studio-owner", RECOVERY, DEADLINE);
    market
}

fn rotate(
    market: &mut Contract,
    epoch: u32,
    old: &str,
    new: &str,
    recovery: &str,
    signer: &str,
    expiry: u64,
) {
    let id = creator_id();
    let next = public(new);
    let fields = [
        id.as_str(),
        &epoch.to_string(),
        &public(old),
        &next,
        &expiry.to_string(),
    ];
    let recovery_sig = sign(recovery, "recover_studio", &fields);
    let new_sig = sign(signer, "recover_studio", &fields);
    market.recover_studio(id, epoch, next, U64(expiry), recovery_sig, new_sig);
}

fn recover(market: &mut Contract) {
    testing_env!(context("relay.testnet")
        .prepaid_gas(near_sdk::Gas::from_tgas(50))
        .build());
    rotate(
        market,
        0,
        "studio-owner",
        REPLACEMENT,
        RECOVERY,
        REPLACEMENT,
        DEADLINE,
    );
}

#[test]
fn enrollment_requires_two_proofs_and_a_paid_direct_creator() {
    let mut market = prepared();
    let id = creator_id();
    assert!(!market.can_enroll_studio_recovery(id.clone()));
    must_fail(|| enroll(&mut market, "studio-owner", RECOVERY, DEADLINE));
    activate(&mut market);
    assert!(market.can_enroll_studio_recovery(id.clone()));
    assert_eq!(
        market.resolve_studio_creator(creator_key()),
        Some(id.clone())
    );
    for (owner, recovery, deadline) in [
        ("other", RECOVERY, DEADLINE),
        ("studio-owner", "other", DEADLINE),
        ("studio-owner", RECOVERY, NOW_MS),
        ("studio-owner", RECOVERY, DEADLINE + 1),
    ] {
        must_fail(|| enroll(&mut market, owner, recovery, deadline));
    }
    assert!(market.get_studio_authority(id.clone()).is_none());
    testing_env!(context("relay.testnet")
        .prepaid_gas(near_sdk::Gas::from_tgas(50))
        .build());
    enroll(&mut market, "studio-owner", RECOVERY, DEADLINE);
    assert_eq!(last_event()["event"], "studio_recovery_enrolled");
    let authority = market.get_studio_authority(id.clone()).unwrap();
    assert_eq!(authority.epoch, 0);
    assert_eq!(authority.creator_public_key, creator_key());
    assert_eq!(authority.recovery_public_key, public(RECOVERY));
    assert_eq!(market.resolve_studio_creator(public(RECOVERY)), None);
    assert!(!market.can_enroll_studio_recovery(id));
    must_fail(|| enroll(&mut market, "studio-owner", RECOVERY, DEADLINE));
}

#[test]
fn recovery_requires_the_enrolled_authority_and_new_key_and_retires_all_past_keys() {
    let mut market = protected();
    for (owner, next, expiry) in [
        ("studio-owner", REPLACEMENT, DEADLINE),
        (RECOVERY, "other", DEADLINE),
        (RECOVERY, REPLACEMENT, NOW_MS),
        (RECOVERY, REPLACEMENT, DEADLINE + 1),
    ] {
        must_fail(|| {
            rotate(
                &mut market,
                0,
                "studio-owner",
                REPLACEMENT,
                owner,
                next,
                expiry,
            )
        });
    }
    must_fail(|| {
        rotate(
            &mut market,
            0,
            "studio-owner",
            RECOVERY,
            RECOVERY,
            RECOVERY,
            DEADLINE,
        )
    });
    must_fail(|| {
        rotate(
            &mut market,
            0,
            "other",
            REPLACEMENT,
            RECOVERY,
            REPLACEMENT,
            DEADLINE,
        )
    });
    recover(&mut market);
    assert_eq!(last_event()["event"], "studio_key_rotated");
    assert_eq!(last_event()["data"][0]["epoch"], 1);
    assert_eq!(market.resolve_studio_creator(creator_key()), None);
    assert_eq!(
        market.resolve_studio_creator(public(REPLACEMENT)),
        Some(creator_id())
    );
    must_fail(|| recover(&mut market));
    must_fail(|| {
        rotate(
            &mut market,
            1,
            REPLACEMENT,
            "studio-owner",
            RECOVERY,
            "studio-owner",
            DEADLINE,
        )
    });
    rotate(
        &mut market,
        1,
        REPLACEMENT,
        "third",
        RECOVERY,
        "third",
        DEADLINE,
    );
    assert_eq!(market.get_studio_authority(creator_id()).unwrap().epoch, 2);
    for retired in ["studio-owner", REPLACEMENT, RECOVERY] {
        assert_eq!(market.resolve_studio_creator(public(retired)), None);
        assert!(!market.is_studio_key_available(public(retired)));
    }
    assert_eq!(
        market.resolve_studio_creator(public("third")),
        Some(creator_id())
    );
}

fn rekey(market: &mut Contract, id: &str, reference: &str, previous: &str, key: &str, expiry: u64) {
    let signature = sign(
        REPLACEMENT,
        "activate_card_upload",
        &[
            creator_id().as_str(),
            id,
            reference,
            previous,
            key,
            &expiry.to_string(),
        ],
    );
    market.activate_card_upload(
        id.into(),
        public(REPLACEMENT),
        key.into(),
        U64(expiry),
        signature,
    );
}

fn direct_finalize(key: &str, expiry: u64) -> PublicationSubmission {
    let mut request = submission(JOB, 1, creator_id().as_str(), ASSET_HASH, "studio_play");
    request.studio_upload_key_hash = Some(sha256_hex(format!("{key}\n{expiry}").as_bytes()));
    request
}

#[test]
fn in_flight_publication_must_match_the_current_upload_authority_after_recovery() {
    let mut market = protected();
    let stale = direct_finalize(UPLOAD_KEY, EXPIRY);
    let legacy = submission(JOB, 1, creator_id().as_str(), ASSET_HASH, "studio_play");
    let bytes = serde_json::to_vec(&legacy).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("studio_upload_key_hash"));
    assert_eq!(
        serde_json::from_slice::<PublicationSubmission>(&bytes).unwrap(),
        legacy
    );
    testing_env!(context("bridge.testnet").build());
    must_fail(|| {
        market.finalize_publication(legacy.clone());
    });
    recover(&mut market);
    let pending = market.get_media_job(JOB.into()).unwrap();
    assert_eq!(pending.upload_public_key, "");
    assert_eq!(pending.upload_key_expires_at_ms, U64(EXPIRY));
    testing_env!(context("bridge.testnet").build());
    must_fail(|| {
        market.finalize_publication(stale.clone());
    });
    let reference = sha256_hex(JOB.as_bytes());
    let key = public("fresh-upload");
    at("relay.testnet", NOW_MS + 2);
    must_fail(|| rekey(&mut market, JOB, &reference, "", &key, EXPIRY));
    must_fail(|| rekey(&mut market, JOB, &reference, UPLOAD_KEY, &key, EXPIRY + 1));
    must_fail(|| {
        market.activate_card_upload(
            JOB.into(),
            creator_key(),
            key.clone(),
            U64(EXPIRY + 1),
            approval(JOB, UPLOAD_KEY, &key, EXPIRY + 1),
        );
    });
    rekey(&mut market, JOB, &reference, "", &key, EXPIRY + 1);
    rekey(&mut market, JOB, &reference, &key, UPLOAD_KEY, EXPIRY + 2);
    at("bridge.testnet", NOW_MS + 3);
    must_fail(|| {
        market.finalize_publication(stale);
    });
    let published = market.finalize_publication(direct_finalize(UPLOAD_KEY, EXPIRY + 2));
    assert_eq!(published.creator_id, creator_id());
    rotate(
        &mut market,
        1,
        REPLACEMENT,
        "third",
        RECOVERY,
        "third",
        DEADLINE,
    );
    assert_eq!(
        market.get_media_job(JOB.into()).unwrap().upload_public_key,
        UPLOAD_KEY
    );
    assert_eq!(market.finalize_publication(legacy), published);
    assert_eq!(market.get_publications_count(), 1);
}

#[test]
fn wallet_and_paid_jobs_keep_the_original_owner_and_balances() {
    let mut market = protected();
    wallet_context(WALLET, WALLET, 1);
    bind(&mut market, WALLET, DEADLINE);
    let request = studio_fee_request(WALLET);
    testing_env!(context(TESTNET_USDC).build());
    assert_eq!(studio_payment(&mut market, WALLET, USDC_FEE, &request), 0);
    let before = market.get_media_job(USDC_JOB.into()).unwrap();
    recover(&mut market);
    assert_eq!(
        market.get_creator_wallet(creator_id()),
        Some(account(WALLET))
    );
    assert!(!market.can_bind_creator_wallet(creator_id()));
    assert_eq!(market.get_platform_balance(), U128(USDC_FEE));
    assert_eq!(market.get_escrow_balance(), U128(0));
    let stale = market.get_media_job(USDC_JOB.into()).unwrap();
    assert_eq!(stale.upload_public_key, "");
    assert_eq!(
        stale.upload_key_expires_at_ms,
        before.upload_key_expires_at_ms
    );
    assert_eq!(stale.creator_id, creator_id());
    assert_eq!(stale.fee_amount, before.fee_amount);
    at("relay.testnet", NOW_MS + 1);
    rekey(
        &mut market,
        USDC_JOB,
        "USDC",
        "",
        &public("next-upload"),
        EXPIRY + 1,
    );
    let refreshed = market.get_media_job(USDC_JOB.into()).unwrap();
    assert_eq!(refreshed.upload_public_key, public("next-upload"));
    assert_eq!(refreshed.creator_id, creator_id());
    assert_eq!(market.get_platform_balance(), U128(USDC_FEE));
    at(TESTNET_USDC, NOW_MS + 2);
    let id = "post-recovery";
    must_fail(|| {
        studio_payment(
            &mut market,
            WALLET,
            USDC_FEE,
            &studio_fee_for(WALLET, "studio-owner", id),
        );
    });
    let next = studio_fee_for(WALLET, REPLACEMENT, id);
    assert_eq!(studio_payment(&mut market, WALLET, USDC_FEE, &next), 0);
    assert_eq!(
        studio_payment(&mut market, WALLET, USDC_FEE, &next),
        USDC_FEE
    );
    let job = market.get_media_job(id.into()).unwrap();
    assert_eq!(job.creator_id, creator_id());
    assert!(!job.upload_public_key.is_empty());
    assert_eq!(market.get_platform_balance(), U128(USDC_FEE * 2));
}

#[test]
fn recovery_revokes_binding_rights_and_only_the_current_signer_can_bind_once() {
    let mut market = protected();
    recover(&mut market);
    wallet_context(WALLET, WALLET, 1);
    must_fail(|| bind(&mut market, WALLET, DEADLINE));
    let fields = [
        creator_id().to_string(),
        WALLET.into(),
        DEADLINE.to_string(),
    ];
    let bind_with = |market: &mut Contract, signer: &str| {
        let signature = sign(
            signer,
            "bind_creator_wallet",
            &[&fields[0], &fields[1], &fields[2]],
        );
        market.bind_creator_wallet(public(signer), U64(DEADLINE), signature);
    };
    must_fail(|| bind_with(&mut market, RECOVERY));
    bind_with(&mut market, REPLACEMENT);
    assert_eq!(
        market.get_creator_wallet(creator_id()),
        Some(account(WALLET))
    );
    assert!(!market.can_bind_creator_wallet(creator_id()));
    must_fail(|| bind_with(&mut market, REPLACEMENT));
}

#[test]
fn pending_creator_aliases_and_reserved_signers_cannot_take_other_roles() {
    let mut market = protected();
    let owner = account(&sha256_hex(
        format!("youtick.studio.v1|{}", public(REPLACEMENT)).as_bytes(),
    ));
    let reserve_as = |market: &mut Contract, creator_id: AccountId, id: &str| {
        let request = CardUploadRequest {
            creator_id,
            job_id: id.into(),
            title: "Other".into(),
            price_usdc: U128(GROSS),
            expected_source_bytes: U128(1_000_000),
            profile_config_sha256: PROFILE_HASH.into(),
        };
        market.issue_card_upload(request, sha256_hex(id.as_bytes()), U128(500), "USD".into());
    };
    operator_env();
    reserve_as(&mut market, owner.clone(), "other-creator");
    assert!(!market.is_studio_key_available(public(REPLACEMENT)));
    must_fail(|| recover(&mut market));
    assert_eq!(
        market.resolve_studio_creator(public(REPLACEMENT)),
        Some(owner)
    );
    assert_eq!(
        market.resolve_studio_creator(creator_key()),
        Some(creator_id())
    );
    let relay = "studio-replacement";
    rotate(
        &mut market,
        0,
        "studio-owner",
        relay,
        RECOVERY,
        relay,
        DEADLINE,
    );
    operator_env();
    for label in [RECOVERY, relay] {
        let reserved = account(&sha256_hex(
            format!("youtick.studio.v1|{}", public(label)).as_bytes(),
        ));
        must_fail(|| reserve_as(&mut market, reserved, "conflict"));
    }
    reserve(&mut market, "new-card-upload");
    assert_eq!(
        market
            .get_media_job("new-card-upload".into())
            .unwrap()
            .creator_id,
        creator_id()
    );
}

#[test]
fn recovery_is_testnet_only_paused_with_sales_and_storage_bounded() {
    let mut market = protected();
    testing_env!(context("guardian.testnet").build());
    market.pause_new_purchases();
    must_fail(|| recover(&mut market));
    testing_env!(context("admin.testnet").build());
    market.request_new_purchases_unpause();
    market.unpause_new_purchases();
    testing_env!(context("relay.testnet")
        .current_account_id(account("market.near"))
        .build());
    must_fail(|| {
        rotate(
            &mut market,
            0,
            "studio-owner",
            REPLACEMENT,
            RECOVERY,
            REPLACEMENT,
            DEADLINE,
        )
    });
    let mut current = "studio-owner".to_string();
    for epoch in 0..32 {
        let new = format!("next-{epoch}");
        at("relay.testnet", NOW_MS + 1);
        rotate(&mut market, epoch, &current, &new, RECOVERY, &new, DEADLINE);
        current = new;
    }
    must_fail(|| {
        rotate(
            &mut market,
            32,
            &current,
            REPLACEMENT,
            RECOVERY,
            REPLACEMENT,
            DEADLINE,
        )
    });
    assert_eq!(market.get_studio_authority(creator_id()).unwrap().epoch, 32);
}

#[test]
fn studio_key_checks_reject_weak_public_key_encodings_before_enrollment() {
    let market = prepared();
    for value in [
        "0000000000000000000000000000000000000000000000000000000000000000",
        "0100000000000000000000000000000000000000000000000000000000000000",
        "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
        "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    ] {
        let mut bytes =
            std::array::from_fn(|i| u8::from_str_radix(&value[i * 2..i * 2 + 2], 16).unwrap());
        assert!(ed25519_dalek::VerifyingKey::from_bytes(&bytes)
            .unwrap()
            .is_weak());
        for _ in 0..2 {
            let encoded = format!("ed25519:{}", near_sdk::bs58::encode(bytes).into_string());
            assert!(!market.is_studio_key_available(encoded.clone()));
            assert_eq!(market.resolve_studio_creator(encoded), None);
            bytes[31] ^= 0x80;
        }
    }
    assert!(market.is_studio_key_available(public("valid")));
}

const MANAGED: &str = "managed-approval";
const GOOGLE_ENROLL: &str = "enroll_google_studio";
const PASSKEY_ENROLL: &str = "enroll_studio_recovery";

fn enroll_managed(market: &mut Contract, owner_action: &str, recovery_action: &str, expiry: u64) {
    let owner = creator_key();
    let recovery = public(MANAGED);
    let id = creator_id();
    let fields = [id.as_str(), &owner, &recovery, &expiry.to_string()];
    let first = sign("studio-owner", owner_action, &fields);
    let second = sign(MANAGED, recovery_action, &fields);
    market.enroll_google_studio(owner, recovery, U64(expiry), first, second);
}

fn google_protected() -> Contract {
    let mut market = prepared();
    activate(&mut market);
    testing_env!(context("relay.testnet")
        .prepaid_gas(near_sdk::Gas::from_tgas(50))
        .build());
    enroll_managed(&mut market, GOOGLE_ENROLL, GOOGLE_ENROLL, DEADLINE);
    market
}

fn recover_managed(market: &mut Contract) {
    testing_env!(context("relay.testnet")
        .prepaid_gas(near_sdk::Gas::from_tgas(50))
        .build());
    rotate(
        market,
        0,
        "studio-owner",
        REPLACEMENT,
        MANAGED,
        REPLACEMENT,
        DEADLINE,
    );
}

#[test]
fn google_enrollment_is_explicit_one_time_and_bound_to_both_approvals() {
    let mut market = prepared();
    let id = creator_id();
    assert!(!market.is_google_studio_recovery(id.clone()));
    must_fail(|| enroll_managed(&mut market, GOOGLE_ENROLL, GOOGLE_ENROLL, DEADLINE));
    activate(&mut market);
    for (first, second, deadline) in [
        (GOOGLE_ENROLL, PASSKEY_ENROLL, DEADLINE),
        (PASSKEY_ENROLL, GOOGLE_ENROLL, DEADLINE),
        (PASSKEY_ENROLL, PASSKEY_ENROLL, DEADLINE),
        (GOOGLE_ENROLL, GOOGLE_ENROLL, NOW_MS),
        (GOOGLE_ENROLL, GOOGLE_ENROLL, DEADLINE + 1),
    ] {
        must_fail(|| enroll_managed(&mut market, first, second, deadline));
    }
    let fields = [
        id.to_string(),
        creator_key(),
        public(MANAGED),
        DEADLINE.to_string(),
    ];
    let fields = fields.each_ref().map(String::as_str);
    must_fail(|| {
        market.enroll_studio_recovery(
            creator_key(),
            public(MANAGED),
            U64(DEADLINE),
            sign("studio-owner", GOOGLE_ENROLL, &fields),
            sign(MANAGED, GOOGLE_ENROLL, &fields),
        )
    });
    assert!(market.get_studio_authority(id.clone()).is_none());
    assert!(!market.is_google_studio_recovery(id.clone()));
    enroll_managed(&mut market, GOOGLE_ENROLL, GOOGLE_ENROLL, DEADLINE);
    assert!(market.is_google_studio_recovery(id.clone()));
    assert_eq!(last_event()["event"], "studio_recovery_enrolled");
    assert_eq!(market.resolve_studio_creator(public(MANAGED)), None);
    assert!(!market.can_enroll_studio_recovery(id.clone()));
    must_fail(|| enroll(&mut market, "studio-owner", RECOVERY, DEADLINE));
    must_fail(|| enroll_managed(&mut market, GOOGLE_ENROLL, GOOGLE_ENROLL, DEADLINE));
    assert_eq!(
        market.get_studio_authority(id).unwrap().recovery_public_key,
        public(MANAGED)
    );
}

#[test]
fn passkey_recovery_cannot_be_downgraded_to_google() {
    let mut market = protected();
    let before = market.get_studio_authority(creator_id());
    must_fail(|| enroll_managed(&mut market, GOOGLE_ENROLL, GOOGLE_ENROLL, DEADLINE));
    must_fail(|| recover_managed(&mut market));
    assert_eq!(market.get_studio_authority(creator_id()), before);
    assert!(!market.is_google_studio_recovery(creator_id()));
    recover(&mut market);
    assert!(market.can_bind_creator_wallet(creator_id()));
}

#[test]
fn google_replacement_publishes_but_cannot_choose_a_payout_wallet() {
    let mut market = google_protected();
    let id = creator_id();
    assert!(market.can_bind_creator_wallet(id.clone()));
    let stale = direct_finalize(UPLOAD_KEY, EXPIRY);
    let job = market.get_media_job(JOB.into()).unwrap();
    must_fail(|| recover(&mut market));
    recover_managed(&mut market);
    must_fail(|| recover_managed(&mut market));
    assert!(market.is_google_studio_recovery(id.clone()));
    assert_eq!(market.resolve_studio_creator(creator_key()), None);
    assert_eq!(
        market.resolve_studio_creator(public(REPLACEMENT)),
        Some(id.clone())
    );
    assert!(!market.can_bind_creator_wallet(id.clone()));
    wallet_context(WALLET, WALLET, 1);
    must_fail(|| bind(&mut market, WALLET, DEADLINE));
    for key in [MANAGED, REPLACEMENT] {
        let signature = sign(
            key,
            "bind_creator_wallet",
            &[id.as_str(), WALLET, &DEADLINE.to_string()],
        );
        must_fail(|| market.bind_creator_wallet(public(key), U64(DEADLINE), signature));
    }
    assert_eq!(market.get_creator_wallet(id.clone()), None);
    assert_eq!(
        market.get_media_job(JOB.into()).unwrap().fee_amount,
        job.fee_amount
    );
    assert_eq!(
        market.get_media_job(JOB.into()).unwrap().upload_public_key,
        ""
    );
    let key = public("replacement-upload");
    at("relay.testnet", NOW_MS + 1);
    rekey(
        &mut market,
        JOB,
        &sha256_hex(JOB.as_bytes()),
        "",
        &key,
        EXPIRY + 1,
    );
    testing_env!(context("bridge.testnet").build());
    must_fail(|| {
        market.finalize_publication(stale);
    });
    let published = market.finalize_publication(direct_finalize(&key, EXPIRY + 1));
    assert_eq!(published.creator_id, id);
    rotate(
        &mut market,
        1,
        REPLACEMENT,
        "next-browser",
        MANAGED,
        "next-browser",
        DEADLINE,
    );
    assert!(!market.can_bind_creator_wallet(id.clone()));
    assert_eq!(market.get_creator_wallet(id), None);
    assert_eq!(market.get_publications_count(), 1);
    assert_eq!(market.get_publication(JOB.into()), Some(published));
}

#[test]
fn google_recovery_preserves_existing_wallet_and_escrow_and_cannot_withdraw() {
    let mut market = google_protected();
    let id = creator_id();
    wallet_context(WALLET, WALLET, 1);
    bind(&mut market, WALLET, DEADLINE);
    let published = finalize(&mut market, JOB, 1, id.as_str(), ASSET_HASH, "studio_play");
    let sale = v2::purchase(JOB, "crypto-holder", GROSS, NOW_MS);
    testing_env!(context(TESTNET_USDC).build());
    assert!(matches!(
        market.ft_on_transfer(account("buyer.testnet"), U128(GROSS), sale.msg.to_string()),
        PromiseOrValue::Value(U128(0))
    ));
    recover_managed(&mut market);
    assert_eq!(market.get_publication(JOB.into()), Some(published));
    assert_eq!(market.get_creator_wallet(id.clone()), Some(account(WALLET)));
    assert_eq!(market.get_escrow_balance(), U128(GROSS));
    assert!(!market.can_bind_creator_wallet(id.clone()));
    wallet_context("other.testnet", "other.testnet", 1);
    must_fail(|| {
        let signature = sign(
            REPLACEMENT,
            "bind_creator_wallet",
            &[id.as_str(), "other.testnet", &DEADLINE.to_string()],
        );
        market.bind_creator_wallet(public(REPLACEMENT), U64(DEADLINE), signature);
    });
    let fee = studio_fee_for(WALLET, REPLACEMENT, "after-rotation");
    testing_env!(context(TESTNET_USDC).build());
    must_fail(|| {
        studio_payment(&mut market, "other.testnet", USDC_FEE, &fee);
    });
    assert_eq!(studio_payment(&mut market, WALLET, USDC_FEE, &fee), 0);
    at("anyone.testnet", NOW_MS + 30 * DAY_MS);
    assert_eq!(market.release_expired(vec![sale.ticket_id]), 1);
    assert_eq!(market.get_creator_balance(id.clone()), U128(0));
    assert_eq!(market.get_creator_balance(account(WALLET)), U128(CREATOR));
    for outsider in ["relay.testnet", "other.testnet", id.as_str()] {
        at(outsider, NOW_MS + 30 * DAY_MS + 1);
        must_fail(|| {
            let _ = market.withdraw_creator_balance();
        });
        assert_eq!(market.get_creator_balance(account(WALLET)), U128(CREATOR));
    }
}
