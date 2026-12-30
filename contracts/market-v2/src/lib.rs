use near_sdk::borsh::{BorshDeserialize, BorshSerialize};
use near_sdk::collections::{LookupMap, LookupSet};
use near_sdk::json_types::{Base64VecU8, U128, U64};
use near_sdk::serde::{Deserialize, Serialize};
use near_sdk::{
    env, near, require, AccountId, Gas, NearToken, PanicOnDefault, Promise, PromiseOrValue,
};

mod ticket_store;
use ticket_store::TicketStore;

const TESTNET_USDC: &str = "3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af";
const MAINNET_USDC: &str = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
const PROFILE: &str = "paid-media-v1";
const PAID_SOURCE_MAX_BYTES: u128 = 20_000_000_000;
// V2 ticket economics and message formats: protocol/youtick-market-v2.
const MIN_TICKET_PRICE_USDC: u128 = 5_000_000;
const PLATFORM_DIVISOR: u128 = 20;
const MAX_VAT_RATE_BPS: u128 = 2_700;
const MAX_SIGNATURE_TTL_MS: u64 = 3_600_000;
// A refund request waits for youtick's decision (72 hours), so its signature may live longer.
const MAX_REFUND_SIGNATURE_TTL_MS: u64 = 7 * 24 * 60 * 60 * 1_000;
const TICKET_SIGNATURE_DOMAIN: &str = "youtick.market-v2.ticket-sig.v1";
const VAT_DOMAIN: &str = "youtick.market-v2.vat.v1";
const BUY_TICKET_V2_ACTION: &str = "buy_ticket_v2";
const MAX_TICKET_DEVICES: usize = 3;
const ESCROW_RELEASE_MS: u64 = 30 * 24 * 60 * 60 * 1_000;
// One ticket_released log is up to ~450 bytes; NEAR caps a call's logs at 16,384 bytes.
const MAX_RELEASE_BATCH: usize = 25;
const MAX_TICKET_READ_BATCH: usize = 20;
// Ticket callbacks restore liabilities on failure; keep headroom above the withdraw callbacks.
const TICKET_CALLBACK_GAS: Gas = Gas::from_tgas(15);
const MIN_UPLOAD_FEE_USDC: u128 = 5_000_000;
const UPLOAD_FEE_PER_GB_USDC: u128 = 500_000;
const FT_TRANSFER_GAS: Gas = Gas::from_tgas(20);
const WITHDRAW_CALLBACK_GAS: Gas = Gas::from_tgas(10);
const QUOTE_MAX_SOURCE_AGE_MS: u64 = 60_000;
const QUOTE_MAX_LIFETIME_MS: u64 = 120_000;
const SPONSORED_UPLOAD_DELEGATE_GAS: u64 = 100_000_000_000_000;
const SPONSORED_UPLOAD_FEE_USDC: u128 = 100_000;
const SPONSORED_UPLOAD_DEPOSIT_YOCTO: u128 = 1;
const SPONSORED_UPLOAD_MAX_BLOCK_WINDOW: u64 = 200;
// Distinct from the V1 Market (2): a code upgrade across the two layouts fails in `migrate`.
// Version 4 can read both encodings. A version 3 binary must fail its migrate check.
const MARKET_STATE_VERSION: u32 = 4;
const PLAYBACK_DEVICE_LIFETIME_MS: u64 = 30 * 24 * 60 * 60 * 1_000;
const PLAYBACK_DEVICE_PREFIX: &[u8] = b"youtick:market:playback-devices:v1:";
// Keep feature controls, direct-job markers and wallet bindings outside the
// deployed Market v2 Borsh layout. Each paid Studio creator has at most one binding.
const STUDIO_DOMAIN: &str = "youtick.studio.v1";
const DIRECT_STUDIO_KEY: &[u8] = b"youtick:market:direct-studio:enabled:v1";
const DIRECT_JOB_PREFIX: &[u8] = b"youtick:market:direct-studio:job:v1:";
const STUDIO_WALLET_PREFIX: &[u8] = b"youtick:market:direct-studio:wallet:v1:";
// Separate slots keep the deployed Contract and MediaJob layouts unchanged.
// Each paid creator reserves one original ID, one recovery key and at most 32 rotations.
const STUDIO_AUTHORITY_PREFIX: &[u8] = b"youtick:market:direct-studio:authority:v1:";
// Existing passkey authorities have no marker. Keep their serialized layout unchanged.
const STUDIO_GOOGLE_PREFIX: &[u8] = b"youtick:market:direct-studio:google:v1:";
const STUDIO_SIGNER_PREFIX: &[u8] = b"youtick:market:direct-studio:signer:v1:";
const STUDIO_JOB_EPOCH_PREFIX: &[u8] = b"youtick:market:direct-studio:epoch:v1:";
const MAX_STUDIO_RECOVERIES: u32 = 32;
const STUDIO_UPLOAD_TTL_MS: u64 = 24 * 60 * 60 * 1000;
const STUDIO_BIND_TTL_MS: u64 = 5 * 60 * 1000;
const CARD_UPLOAD_KEY_SEQUENCE: &[u8] = b"market-v2:card-upload-key-sequence";
const NEW_PURCHASES_PAUSED_KEY: &[u8] = b"youtick:market:control:new-purchases-paused:v1";
const PUBLIC_TESTNET_BETA_STATE_KEY: &[u8] = b"youtick:market:public-testnet-beta:state:v1";
const PUBLIC_TESTNET_BETA_JOB_PREFIX: &[u8] = b"youtick:market:public-testnet-beta:job:v1:";
const PUBLIC_TESTNET_BETA_DAY_PREFIX: &[u8] = b"youtick:market:public-testnet-beta:day:v1:";
const PUBLIC_TESTNET_BETA_MAX_SOURCE_BYTES: u128 = 1_000_000_000;
const PUBLIC_TESTNET_BETA_MAX_JOBS: u32 = 10;
const PUBLIC_TESTNET_BETA_UPLOAD_MS: u64 = 13 * 24 * 60 * 60 * 1_000;
const PUBLIC_TESTNET_BETA_TOTAL_MS: u64 = 14 * 24 * 60 * 60 * 1_000;
const PUBLIC_TESTNET_BETA_JOB_TTL_MS: u64 = 24 * 60 * 60 * 1_000;
const PUBLIC_TESTNET_BETA_START_RUNWAY_BYTES: u128 = 100_000;
const PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES: u128 = 25_000;
// Pending role rotations live outside Contract for the same Borsh-layout reason.
const ROLE_ROTATION_PREFIX: &[u8] = b"youtick:market:role-rotation:v1:";
const BRIDGE_UNFREEZE_REQUEST_KEY: &[u8] = b"youtick:market:control:bridge-unfreeze-request:v1";
const NEW_PURCHASES_UNPAUSE_REQUEST_KEY: &[u8] =
    b"youtick:market:control:new-purchases-unpause-request:v1";
// Mainnet delays; every `.testnet` deployment uses zero (owner decision 2026-10-03).
const MAINNET_ROLE_ROTATION_DELAY_MS: u64 = 48 * 60 * 60 * 1_000;
const MAINNET_BRIDGE_ROTATION_DELAY_MS: u64 = 48 * 60 * 60 * 1_000;
const MAINNET_REOPEN_DELAY_MS: u64 = 24 * 60 * 60 * 1_000;
const MAINNET_CODE_UPGRADE_DELAY_MS: u64 = 48 * 60 * 60 * 1_000;
const CODE_UPGRADE_KEY: &[u8] = b"youtick:market:control:code-upgrade:v1";
const CODE_UPGRADE_MIGRATE_GAS: Gas = Gas::from_tgas(50);
const STREAM_PROFILE_HASH: &str =
    "1128da32be3187c804326ef68a3c4c5344b47fc956a09ee88f8c0779ea5f4c64";

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FeeAsset {
    Usdc,
    Near,
    CardUsd,
}

#[derive(Clone, Copy)]
pub struct StorageKey(pub &'static [u8]);

impl near_sdk::IntoStorageKey for StorageKey {
    fn into_storage_key(self) -> Vec<u8> {
        self.0.to_vec()
    }
}

impl StorageKey {
    const MEDIA_JOBS: Self = Self(b"market-v2:jobs");
    const PUBLICATIONS: Self = Self(b"market-v2:publications");
    const ASSET_BINDINGS: Self = Self(b"market-v2:asset-bindings");
    const PLAYBACK_BINDINGS: Self = Self(b"market-v2:playback-bindings");
    const TICKETS: Self = Self(b"market-v2:tickets");
    const VAT_KEYS: Self = Self(b"market-v2:vat-keys");
    const CARD_REFERENCES: Self = Self(b"market-v2:card-references");
    const CREATOR_BALANCES: Self = Self(b"market-v2:creator-balances");
    const TAKEDOWNS: Self = Self(b"market-v2:takedowns");
    const PUBLICATION_IDS: Self = Self(b"market-v2:publication-ids");
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MediaJobStatus {
    Authorized,
    Published,
    Voided,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PublicationAvailability {
    Active,
    SalesSuspended,
    Takedown,
}

enum StudioRecovery {
    Passkey,
    Google,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StudioAuthority {
    pub creator_public_key: String,
    pub recovery_public_key: String,
    pub epoch: u32,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MediaJob {
    pub job_id: String,
    pub creator_id: AccountId,
    pub profile_id: String,
    pub profile_config_sha256: String,
    pub title: String,
    pub price_usdc: U128,
    pub expected_source_bytes: U128,
    pub generation: u64,
    pub status: MediaJobStatus,
    pub created_at_ms: u64,
    pub published_at_ms: Option<u64>,
    pub fee_asset: FeeAsset,
    pub fee_amount: U128,
    pub fee_usd_micro: U128,
    pub upload_public_key: String,
    pub upload_key_expires_at_ms: U64,
    pub fee_quote_hash: Option<String>,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Publication {
    pub publication_id: String,
    pub creator_id: AccountId,
    pub title: String,
    pub price_usdc: U128,
    pub generation: u64,
    pub expected_source_bytes: U128,
    pub profile_id: String,
    pub profile_config_sha256: String,
    pub asset_id_hash: String,
    pub playback_id: String,
    pub project_id_hash: String,
    pub verified_source_bytes: U128,
    pub provider_source_fingerprint: Option<String>,
    pub ready_at_ms: U64,
    pub published_availability: PublicationAvailability,
    pub availability: PublicationAvailability,
    pub published_at_ms: u64,
}

#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicationSubmission {
    pub job_id: String,
    /// Only for a direct Studio publication. Absent from legacy submissions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub studio_upload_key_hash: Option<String>,
    pub generation: u64,
    pub creator_id: AccountId,
    pub expected_source_bytes: U128,
    pub profile_id: String,
    pub profile_config_sha256: String,
    pub asset_id_hash: String,
    pub playback_id: String,
    pub project_id_hash: String,
    pub verified_source_bytes: U128,
    pub provider_source_fingerprint: Option<String>,
    pub ready_at_ms: U64,
    pub availability: PublicationAvailability,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TakedownRecord {
    pub publication_id: String,
    pub reason_code: String,
    pub incident_id: String,
    pub evidence_sha256: String,
    pub effective_at_ms: U64,
    pub recorded_at_ms: U64,
}

#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GovernanceState {
    pub state_version: u32,
    pub admin_account_id: AccountId,
    pub guardian_account_id: AccountId,
    pub active_bridge_account_id: AccountId,
    pub pending_bridge_account_id: Option<AccountId>,
    pub bridge_frozen: bool,
    pub new_purchases_paused: bool,
    pub bridge_rotation_proposed_at_ms: Option<U64>,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingCodeUpgrade {
    pub code_sha256: String,
    pub proposed_at_ms: U64,
    pub executable_at_ms: U64,
}

#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GovernanceTimelocks {
    pub role_rotation_delay_ms: U64,
    pub bridge_rotation_delay_ms: U64,
    pub reopen_delay_ms: U64,
    pub code_upgrade_delay_ms: U64,
    pub bridge_rotation_executable_at_ms: Option<U64>,
    pub bridge_unfreeze_requested_at_ms: Option<U64>,
    pub bridge_unfreeze_executable_at_ms: Option<U64>,
    pub new_purchases_unpause_requested_at_ms: Option<U64>,
    pub new_purchases_unpause_executable_at_ms: Option<U64>,
}

#[near(serializers = [borsh, json])]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GovernanceRole {
    Admin,
    Guardian,
    Platform,
    TakedownAuthority,
    PaymentOperator,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingRoleRotation {
    pub role: GovernanceRole,
    pub current_account_id: AccountId,
    pub next_account_id: AccountId,
    pub proposed_at_ms: U64,
    pub executable_at_ms: U64,
}

#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StorageReserveStatus {
    pub storage_usage_bytes: U64,
    pub storage_byte_cost_yocto: U128,
    pub storage_stake_yocto: U128,
    pub operational_reserve_yocto: U128,
    pub account_balance_yocto: U128,
    pub reserve_headroom_yocto: U128,
    pub reserve_runway_bytes: U128,
    pub reserve_covered: bool,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicTestnetBetaState {
    pub version: u32,
    pub started_at_ms: U64,
    pub upload_closes_at_ms: U64,
    pub ends_at_ms: U64,
    pub closed_at_ms: Option<U64>,
    pub total_job_count: u32,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicTestnetBetaJob {
    pub creator_id: AccountId,
    pub generation: u64,
    pub request_sha256: String,
    pub sponsor_quote_id: String,
    pub admitted_at_ms: U64,
    pub deadline_at_ms: U64,
}

#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MarketInitConfig {
    pub platform_account_id: AccountId,
    pub bridge_account_id: AccountId,
    pub takedown_authority_id: AccountId,
    pub admin_account_id: AccountId,
    pub guardian_account_id: AccountId,
    pub quote_public_key: Base64VecU8,
    pub quote_key_version: u32,
    pub near_operational_reserve: U128,
    pub tax_account_id: AccountId,
    /// `ed25519:<base58>` key of the youtick VAT signer.
    pub vat_public_key: String,
    pub vat_key_version: u32,
    /// Writes and voids card tickets after verified payment-provider events (gate E3d).
    pub payment_operator_id: AccountId,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TicketRail {
    Crypto,
    Card,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TicketStatus {
    Purchased,
    Watched,
    Refunded,
    Released,
    Voided,
    /// A crypto ticket watched while its gross amount is still in escrow. Appended last so the
    /// Borsh discriminants of the earlier statuses do not change. A crypto ticket in `Watched`
    /// was settled on watch by the earlier code (testnet only) and is never refunded or released.
    WatchedInEscrow,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TicketDevice {
    pub session_public_key: String,
    pub certificate_sha256: String,
    pub authorized_at_ms: U64,
    pub expires_at_ms: U64,
}

/// A ticket is keyed by `ticket_id = sha256(ticket public key)` and never records the buyer.
/// The whole gross amount stays in escrow until the ticket settles. Tickets are never deleted.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ticket {
    pub ticket_id: String,
    pub ticket_public_key: String,
    pub publication_id: String,
    pub creator_id: AccountId,
    pub rail: TicketRail,
    pub status: TicketStatus,
    pub gross_usdc_micro: U128,
    pub vat_usdc_micro: U128,
    pub platform_usdc_micro: U128,
    pub creator_usdc_micro: U128,
    pub vat_key_version: u32,
    pub purchased_at_ms: U64,
    pub device_epoch: u32,
    pub devices: Vec<TicketDevice>,
    /// Only card tickets expose a payment reference, amount and currency.
    pub card: Option<CardTicketData>,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CardTicketData {
    pub payment_reference_hmac: String,
    pub gross_minor: U64,
    pub currency: String,
}

/// A device bound to a card ticket by the ticket key's `card_purchase` signature.
#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SignedTicketDevice {
    pub session_public_key: String,
    pub certificate_sha256: String,
    pub expires_at_ms: String,
    pub signature: String,
}

#[derive(Deserialize)]
#[serde(crate = "near_sdk::serde", deny_unknown_fields)]
struct TicketDeviceBinding {
    session_public_key: String,
    certificate_sha256: String,
    expires_at_ms: String,
    signature: String,
}

#[derive(Deserialize)]
#[serde(crate = "near_sdk::serde", deny_unknown_fields)]
struct VatAttestation {
    vat_usdc_micro: String,
    expires_at_ms: String,
    key_version: String,
    signature: String,
}

#[derive(Deserialize)]
#[serde(crate = "near_sdk::serde", deny_unknown_fields)]
struct PurchaseMessageV2 {
    action: String,
    publication_id: String,
    ticket_public_key: String,
    device: TicketDeviceBinding,
    vat: VatAttestation,
}

#[derive(Deserialize)]
#[serde(crate = "near_sdk::serde", deny_unknown_fields)]
struct StudioUploadMessage {
    action: String,
    creator_public_key: String,
    creator_signature: String,
    job_id: String,
    title: String,
    price_usdc: String,
    expected_source_bytes: String,
    profile_id: String,
    profile_config_sha256: String,
    upload_public_key: String,
    upload_key_expires_at_ms: String,
}

#[derive(Deserialize)]
#[serde(crate = "near_sdk::serde")]
struct TransferMessage {
    action: Option<String>,
    publication_id: Option<String>,
    job_id: Option<String>,
    title: Option<String>,
    price_usdc: Option<U128>,
    expected_source_bytes: Option<U128>,
    profile_id: Option<String>,
    profile_config_sha256: Option<String>,
    upload_public_key: Option<String>,
    upload_key_expires_at_ms: Option<U64>,
    sponsor_quote: Option<SponsoredUploadQuote>,
    sponsor_quote_signature: Option<Base64VecU8>,
    playback_session: Option<PlaybackSessionAuthorization>,
}

#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PlaybackSessionAuthorization {
    pub session_public_key: String,
    pub certificate_sha256: String,
    pub authorization_duration_ms: U64,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlaybackDevice {
    pub session_public_key: String,
    pub certificate_sha256: String,
    pub authorized_at_ms: U64,
    pub expires_at_ms: U64,
    // None denotes a delegated payment: the Bridge verifies the user's delegate,
    // never the relayer's signer key, before granting playback.
    pub authorizing_public_key: Option<String>,
}

#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CardUploadRequest {
    pub creator_id: AccountId,
    pub job_id: String,
    pub title: String,
    pub price_usdc: U128,
    pub expected_source_bytes: U128,
    pub profile_config_sha256: String,
}

#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PaidJobRequest {
    pub creator_id: AccountId,
    pub job_id: String,
    pub title: String,
    pub price_usdc: U128,
    pub expected_source_bytes: U128,
    pub profile_id: String,
    pub profile_config_sha256: String,
    pub upload_public_key: String,
    pub upload_key_expires_at_ms: U64,
}

#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreatorFeeQuote {
    pub domain: String,
    pub version: String,
    pub network: String,
    pub contract_id: AccountId,
    pub creator_id: AccountId,
    pub job_id: String,
    pub expected_source_bytes: U128,
    pub fee_usd_micro: U128,
    pub near_usd_micro: U128,
    pub fee_near_yocto: U128,
    pub rate_source: String,
    pub rate_timestamp_ms: U64,
    pub expires_at_ms: U64,
    pub quote_key_version: u32,
    pub quote_id: String,
}

#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SponsoredUploadQuote {
    pub domain: String,
    pub version: String,
    pub network: String,
    pub contract_id: AccountId,
    pub creator_id: AccountId,
    pub job_id: String,
    pub request_sha256: String,
    pub expected_source_bytes: U128,
    pub upload_fee_usdc: U128,
    pub sponsor_fee_usdc: U128,
    pub total_fee_usdc: U128,
    pub delegate_receiver_id: AccountId,
    pub delegate_method: String,
    pub delegate_gas: U64,
    pub delegate_deposit_yocto: U128,
    pub issued_at_ms: U64,
    pub quote_block_height: U64,
    pub max_delegate_block_height: U64,
    pub expires_at_ms: U64,
    pub quote_key_version: u32,
    pub quote_id: String,
}

#[derive(Serialize)]
#[serde(crate = "near_sdk::serde")]
struct FtTransferArgs {
    receiver_id: AccountId,
    amount: U128,
    memo: Option<String>,
}

#[derive(Serialize)]
#[serde(crate = "near_sdk::serde")]
struct CreatorWithdrawCallbackArgs {
    creator_id: AccountId,
    amount: U128,
    withdrawal_id: String,
}

#[derive(Serialize)]
#[serde(crate = "near_sdk::serde")]
struct TicketRefundCallbackArgs {
    ticket_id: String,
    receiver_id: AccountId,
    amount: U128,
    restore_status: Option<TicketStatus>,
}

#[derive(Serialize)]
#[serde(crate = "near_sdk::serde")]
struct PlatformWithdrawCallbackArgs {
    amount: U128,
}

#[derive(Serialize)]
#[serde(crate = "near_sdk::serde")]
struct NearWithdrawCallbackArgs {
    amount: U128,
}

#[near(contract_state)]
#[derive(PanicOnDefault)]
pub struct Contract {
    state_version: u32,
    platform_account_id: AccountId,
    admin_account_id: AccountId,
    guardian_account_id: AccountId,
    active_bridge_account_id: AccountId,
    pending_bridge_account_id: Option<AccountId>,
    bridge_frozen: bool,
    bridge_rotation_proposed_at_ms: Option<u64>,
    takedown_authority_id: AccountId,
    media_jobs: LookupMap<String, MediaJob>,
    publications: LookupMap<String, Publication>,
    asset_bindings: LookupMap<String, String>,
    playback_bindings: LookupMap<String, String>,
    tickets: TicketStore,
    creator_balances: LookupMap<AccountId, u128>,
    takedowns: LookupMap<String, TakedownRecord>,
    platform_balance: u128,
    publication_ids: LookupMap<u64, String>,
    publication_count: u64,
    platform_near_balance: u128,
    quote_public_key: Vec<u8>,
    quote_key_version: u32,
    near_operational_reserve: u128,
    tax_account_id: AccountId,
    vat_keys: LookupMap<u32, Vec<u8>>,
    payment_operator_id: AccountId,
    // Each provider payment reference may create one card ticket only.
    card_references: LookupSet<String>,
    // USDC held for tickets that have not settled yet; never available for withdrawal.
    escrow_balance: u128,
    // Settled VAT owed to the tax account.
    tax_balance: u128,
}

#[near]
impl Contract {
    #[init]
    pub fn new(config: MarketInitConfig) -> Self {
        let MarketInitConfig {
            platform_account_id,
            bridge_account_id,
            takedown_authority_id,
            admin_account_id,
            guardian_account_id,
            quote_public_key,
            quote_key_version,
            near_operational_reserve,
            tax_account_id,
            vat_public_key,
            vat_key_version,
            payment_operator_id,
        } = config;
        require!(
            payment_operator_id != bridge_account_id
                && payment_operator_id != platform_account_id
                && payment_operator_id != admin_account_id
                && payment_operator_id != guardian_account_id
                && payment_operator_id != takedown_authority_id
                && payment_operator_id != tax_account_id,
            "Payment operator must be a separate authority"
        );
        require!(vat_key_version > 0, "VAT key version must be positive");
        require!(
            tax_account_id != platform_account_id && tax_account_id != bridge_account_id,
            "Tax account must be separate"
        );
        let vat_public_key = parse_ed25519_key(&vat_public_key);
        require!(
            platform_account_id != bridge_account_id,
            "Platform and bridge accounts must differ"
        );
        require!(
            quote_public_key.0.len() == 32,
            "Quote public key must be Ed25519"
        );
        require!(quote_key_version > 0, "Quote key version must be positive");
        require!(
            admin_account_id != guardian_account_id,
            "Admin and guardian accounts must differ"
        );
        require!(
            admin_account_id != bridge_account_id && guardian_account_id != bridge_account_id,
            "Admin, guardian and bridge accounts must differ"
        );
        require!(
            takedown_authority_id != bridge_account_id
                && takedown_authority_id != platform_account_id,
            "Takedown authority must be separate"
        );
        let mut vat_keys = LookupMap::new(StorageKey::VAT_KEYS);
        vat_keys.insert(&vat_key_version, &vat_public_key.to_vec());
        Self {
            state_version: MARKET_STATE_VERSION,
            platform_account_id,
            admin_account_id,
            guardian_account_id,
            active_bridge_account_id: bridge_account_id,
            pending_bridge_account_id: None,
            bridge_frozen: false,
            bridge_rotation_proposed_at_ms: None,
            takedown_authority_id,
            media_jobs: LookupMap::new(StorageKey::MEDIA_JOBS),
            publications: LookupMap::new(StorageKey::PUBLICATIONS),
            asset_bindings: LookupMap::new(StorageKey::ASSET_BINDINGS),
            playback_bindings: LookupMap::new(StorageKey::PLAYBACK_BINDINGS),
            tickets: TicketStore::new(),
            creator_balances: LookupMap::new(StorageKey::CREATOR_BALANCES),
            takedowns: LookupMap::new(StorageKey::TAKEDOWNS),
            platform_balance: 0,
            publication_ids: LookupMap::new(StorageKey::PUBLICATION_IDS),
            publication_count: 0,
            platform_near_balance: 0,
            quote_public_key: quote_public_key.0,
            quote_key_version,
            near_operational_reserve: near_operational_reserve.0,
            tax_account_id,
            vat_keys,
            payment_operator_id,
            card_references: LookupSet::new(StorageKey::CARD_REFERENCES),
            escrow_balance: 0,
            tax_balance: 0,
        }
    }

    pub fn freeze_bridge(&mut self) {
        self.assert_guardian();
        if self.bridge_frozen {
            return;
        }
        self.bridge_frozen = true;
        emit_governance_event(
            "bridge_frozen",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "active_bridge_account_id": self.active_bridge_account_id,
            }),
        );
    }

    pub fn request_bridge_unfreeze(&mut self) -> U64 {
        self.assert_admin();
        require!(self.bridge_frozen, "Bridge is not frozen");
        if let Some(requested_at_ms) = read_raw::<u64>(BRIDGE_UNFREEZE_REQUEST_KEY) {
            return U64(requested_at_ms);
        }
        let requested_at_ms = env::block_timestamp_ms();
        write_raw(BRIDGE_UNFREEZE_REQUEST_KEY, &requested_at_ms);
        emit_governance_event(
            "bridge_unfreeze_requested",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "active_bridge_account_id": self.active_bridge_account_id,
                "requested_at_ms": requested_at_ms.to_string(),
                "executable_at_ms": self.reopen_executable_at_ms(requested_at_ms).to_string(),
            }),
        );
        U64(requested_at_ms)
    }

    pub fn cancel_bridge_unfreeze(&mut self) {
        self.assert_admin_or_guardian();
        if read_raw::<u64>(BRIDGE_UNFREEZE_REQUEST_KEY).is_none() {
            return;
        }
        env::storage_remove(BRIDGE_UNFREEZE_REQUEST_KEY);
        emit_governance_event(
            "bridge_unfreeze_cancelled",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "active_bridge_account_id": self.active_bridge_account_id,
            }),
        );
    }

    pub fn unfreeze_bridge(&mut self) {
        self.assert_admin();
        if !self.bridge_frozen {
            env::storage_remove(BRIDGE_UNFREEZE_REQUEST_KEY);
            return;
        }
        self.assert_reopen_elapsed(BRIDGE_UNFREEZE_REQUEST_KEY);
        env::storage_remove(BRIDGE_UNFREEZE_REQUEST_KEY);
        self.bridge_frozen = false;
        emit_governance_event(
            "bridge_unfrozen",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "active_bridge_account_id": self.active_bridge_account_id,
            }),
        );
    }

    pub fn pause_new_purchases(&mut self) {
        self.assert_guardian();
        if self.new_purchases_paused() {
            return;
        }
        env::storage_write(NEW_PURCHASES_PAUSED_KEY, &[1]);
        emit_governance_event(
            "new_purchases_paused",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
            }),
        );
    }

    pub fn request_new_purchases_unpause(&mut self) -> U64 {
        self.assert_admin();
        require!(self.new_purchases_paused(), "New purchases are not paused");
        if let Some(requested_at_ms) = read_raw::<u64>(NEW_PURCHASES_UNPAUSE_REQUEST_KEY) {
            return U64(requested_at_ms);
        }
        let requested_at_ms = env::block_timestamp_ms();
        write_raw(NEW_PURCHASES_UNPAUSE_REQUEST_KEY, &requested_at_ms);
        emit_governance_event(
            "new_purchases_unpause_requested",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "requested_at_ms": requested_at_ms.to_string(),
                "executable_at_ms": self.reopen_executable_at_ms(requested_at_ms).to_string(),
            }),
        );
        U64(requested_at_ms)
    }

    pub fn cancel_new_purchases_unpause(&mut self) {
        self.assert_admin_or_guardian();
        if read_raw::<u64>(NEW_PURCHASES_UNPAUSE_REQUEST_KEY).is_none() {
            return;
        }
        env::storage_remove(NEW_PURCHASES_UNPAUSE_REQUEST_KEY);
        emit_governance_event(
            "new_purchases_unpause_cancelled",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
            }),
        );
    }

    pub fn unpause_new_purchases(&mut self) {
        self.assert_admin();
        if !self.new_purchases_paused() {
            env::storage_remove(NEW_PURCHASES_UNPAUSE_REQUEST_KEY);
            return;
        }
        self.assert_reopen_elapsed(NEW_PURCHASES_UNPAUSE_REQUEST_KEY);
        env::storage_remove(NEW_PURCHASES_UNPAUSE_REQUEST_KEY);
        env::storage_remove(NEW_PURCHASES_PAUSED_KEY);
        emit_governance_event(
            "new_purchases_unpaused",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
            }),
        );
    }

    pub fn start_public_testnet_beta(&mut self) -> PublicTestnetBetaState {
        self.assert_admin();
        require!(
            !self.direct_studio_enabled(),
            "Direct Studio already enabled"
        );
        require!(
            self.network_id() == "testnet",
            "Public beta is testnet only"
        );
        require!(self.new_purchases_paused(), "New purchases must be paused");
        require!(
            self.public_testnet_beta_state().is_none(),
            "Public beta already started"
        );
        self.assert_runway(PUBLIC_TESTNET_BETA_START_RUNWAY_BYTES);
        let started_at_ms = env::block_timestamp_ms();
        let state = PublicTestnetBetaState {
            version: 1,
            started_at_ms: U64(started_at_ms),
            upload_closes_at_ms: U64(started_at_ms
                .checked_add(PUBLIC_TESTNET_BETA_UPLOAD_MS)
                .expect("Public beta upload close overflow")),
            ends_at_ms: U64(started_at_ms
                .checked_add(PUBLIC_TESTNET_BETA_TOTAL_MS)
                .expect("Public beta end overflow")),
            closed_at_ms: None,
            total_job_count: 0,
        };
        write_raw(PUBLIC_TESTNET_BETA_STATE_KEY, &state);
        emit_governance_event(
            "public_testnet_beta_started",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "started_at_ms": state.started_at_ms,
                "upload_closes_at_ms": state.upload_closes_at_ms,
                "ends_at_ms": state.ends_at_ms,
            }),
        );
        state
    }

    pub fn close_public_testnet_beta(&mut self) -> PublicTestnetBetaState {
        self.assert_guardian();
        let mut state = self
            .public_testnet_beta_state()
            .expect("Public beta has not started");
        if state.closed_at_ms.is_some() {
            return state;
        }
        state.closed_at_ms = Some(U64(env::block_timestamp_ms()));
        write_raw(PUBLIC_TESTNET_BETA_STATE_KEY, &state);
        env::storage_write(NEW_PURCHASES_PAUSED_KEY, &[1]);
        emit_governance_event(
            "public_testnet_beta_closed",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "closed_at_ms": state.closed_at_ms,
                "total_job_count": state.total_job_count,
            }),
        );
        state
    }

    pub fn propose_bridge(&mut self, next_bridge_account_id: AccountId) {
        self.assert_admin();
        self.assert_valid_bridge_account(&next_bridge_account_id);
        if self.pending_bridge_account_id.as_ref() == Some(&next_bridge_account_id) {
            return;
        }
        require!(
            self.pending_bridge_account_id.is_none(),
            "Bridge rotation already pending"
        );
        let proposed_at_ms = env::block_timestamp_ms();
        self.pending_bridge_account_id = Some(next_bridge_account_id.clone());
        self.bridge_rotation_proposed_at_ms = Some(proposed_at_ms);
        emit_governance_event(
            "bridge_rotation_proposed",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "active_bridge_account_id": self.active_bridge_account_id,
                "pending_bridge_account_id": next_bridge_account_id,
                "proposed_at_ms": proposed_at_ms.to_string(),
                "executable_at_ms": self.bridge_rotation_executable_at_ms(proposed_at_ms).to_string(),
            }),
        );
    }

    pub fn cancel_bridge_rotation(&mut self) {
        self.assert_admin_or_guardian();
        let Some(pending_bridge_account_id) = self.pending_bridge_account_id.take() else {
            return;
        };
        self.bridge_rotation_proposed_at_ms = None;
        emit_governance_event(
            "bridge_rotation_cancelled",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "active_bridge_account_id": self.active_bridge_account_id,
                "pending_bridge_account_id": pending_bridge_account_id,
            }),
        );
    }

    pub fn execute_bridge_rotation(&mut self) {
        self.assert_admin();
        let proposed_at_ms = self
            .bridge_rotation_proposed_at_ms
            .expect("Bridge rotation is not pending");
        require!(
            env::block_timestamp_ms() >= self.bridge_rotation_executable_at_ms(proposed_at_ms),
            "Bridge rotation timelock has not elapsed"
        );
        let next_bridge_account_id = self
            .pending_bridge_account_id
            .take()
            .expect("Bridge rotation is not pending");
        let previous_bridge_account_id =
            std::mem::replace(&mut self.active_bridge_account_id, next_bridge_account_id);
        self.bridge_rotation_proposed_at_ms = None;
        emit_governance_event(
            "bridge_rotated",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "previous_bridge_account_id": previous_bridge_account_id,
                "active_bridge_account_id": self.active_bridge_account_id,
            }),
        );
    }

    pub fn propose_role_rotation(
        &mut self,
        role: GovernanceRole,
        next_account_id: AccountId,
    ) -> PendingRoleRotation {
        self.assert_admin();
        if let Some(pending) = read_raw::<PendingRoleRotation>(&role_rotation_key(role)) {
            require!(
                pending.next_account_id == next_account_id,
                "Role rotation already pending"
            );
            return pending;
        }
        self.assert_valid_role_assignment(role, &next_account_id);
        let proposed_at_ms = env::block_timestamp_ms();
        let pending = PendingRoleRotation {
            role,
            current_account_id: self.role_account_id(role).clone(),
            next_account_id,
            proposed_at_ms: U64(proposed_at_ms),
            executable_at_ms: U64(proposed_at_ms
                .checked_add(self.role_rotation_delay_ms())
                .expect("Role rotation delay overflow")),
        };
        write_raw(&role_rotation_key(role), &pending);
        emit_governance_event(
            "role_rotation_proposed",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "role": role,
                "current_account_id": pending.current_account_id,
                "next_account_id": pending.next_account_id,
                "proposed_at_ms": pending.proposed_at_ms,
                "executable_at_ms": pending.executable_at_ms,
            }),
        );
        pending
    }

    pub fn cancel_role_rotation(&mut self, role: GovernanceRole) {
        self.assert_admin_or_guardian();
        let Some(pending) = read_raw::<PendingRoleRotation>(&role_rotation_key(role)) else {
            return;
        };
        env::storage_remove(&role_rotation_key(role));
        emit_governance_event(
            "role_rotation_cancelled",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "role": role,
                "current_account_id": pending.current_account_id,
                "next_account_id": pending.next_account_id,
            }),
        );
    }

    pub fn execute_role_rotation(&mut self, role: GovernanceRole) {
        self.assert_admin();
        let pending = read_raw::<PendingRoleRotation>(&role_rotation_key(role))
            .expect("Role rotation is not pending");
        require!(
            env::block_timestamp_ms() >= pending.executable_at_ms.0,
            "Role rotation timelock has not elapsed"
        );
        require!(
            self.role_account_id(role) == &pending.current_account_id,
            "Role changed since rotation was proposed"
        );
        // Other roles may have rotated meanwhile; re-check separation now.
        self.assert_valid_role_assignment(role, &pending.next_account_id);
        env::storage_remove(&role_rotation_key(role));
        let next_account_id = pending.next_account_id.clone();
        let previous_account_id = match role {
            GovernanceRole::Admin => std::mem::replace(&mut self.admin_account_id, next_account_id),
            GovernanceRole::Guardian => {
                std::mem::replace(&mut self.guardian_account_id, next_account_id)
            }
            GovernanceRole::Platform => {
                std::mem::replace(&mut self.platform_account_id, next_account_id)
            }
            GovernanceRole::TakedownAuthority => {
                std::mem::replace(&mut self.takedown_authority_id, next_account_id)
            }
            GovernanceRole::PaymentOperator => {
                std::mem::replace(&mut self.payment_operator_id, next_account_id)
            }
        };
        emit_governance_event(
            "role_rotated",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "role": role,
                "previous_account_id": previous_account_id,
                "active_account_id": pending.next_account_id,
            }),
        );
    }

    pub fn propose_code_upgrade(&mut self, code_sha256: String) -> PendingCodeUpgrade {
        self.assert_admin();
        assert_sha256("code_sha256", &code_sha256);
        if let Some(pending) = read_raw::<PendingCodeUpgrade>(CODE_UPGRADE_KEY) {
            require!(
                pending.code_sha256 == code_sha256,
                "Code upgrade already pending"
            );
            return pending;
        }
        let proposed_at_ms = env::block_timestamp_ms();
        let pending = PendingCodeUpgrade {
            code_sha256,
            proposed_at_ms: U64(proposed_at_ms),
            executable_at_ms: U64(proposed_at_ms
                .checked_add(self.governance_delay_ms(MAINNET_CODE_UPGRADE_DELAY_MS))
                .expect("Code upgrade delay overflow")),
        };
        write_raw(CODE_UPGRADE_KEY, &pending);
        emit_governance_event(
            "code_upgrade_proposed",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "code_sha256": pending.code_sha256,
                "proposed_at_ms": pending.proposed_at_ms,
                "executable_at_ms": pending.executable_at_ms,
            }),
        );
        pending
    }

    pub fn cancel_code_upgrade(&mut self) {
        self.assert_admin_or_guardian();
        let Some(pending) = read_raw::<PendingCodeUpgrade>(CODE_UPGRADE_KEY) else {
            return;
        };
        env::storage_remove(CODE_UPGRADE_KEY);
        emit_governance_event(
            "code_upgrade_cancelled",
            near_sdk::serde_json::json!({
                "actor_id": env::predecessor_account_id(),
                "code_sha256": pending.code_sha256,
            }),
        );
    }

    /// Permissionless: the hash and timelock fix what and when. The raw
    /// WASM is the call input, not JSON. Deploy and `migrate` form one
    /// batch, so a failing migrate leaves the current code in place.
    pub fn execute_code_upgrade(&mut self) -> Promise {
        let pending =
            read_raw::<PendingCodeUpgrade>(CODE_UPGRADE_KEY).expect("Code upgrade is not pending");
        require!(
            env::block_timestamp_ms() >= pending.executable_at_ms.0,
            "Code upgrade timelock has not elapsed"
        );
        let code = env::input().expect("Code upgrade requires WASM input");
        require!(
            hex_sha256(&code) == pending.code_sha256,
            "Code does not match the proposed SHA-256"
        );
        Promise::new(env::current_account_id())
            .deploy_contract(code)
            .function_call(
                "migrate".to_string(),
                Vec::new(),
                NearToken::from_yoctonear(0),
                CODE_UPGRADE_MIGRATE_GAS,
            )
    }

    /// Runs in the new code. Same-layout upgrades only clear the pending
    /// record; a layout change must read its previous struct here.
    #[private]
    #[init(ignore_state)]
    pub fn migrate() -> Self {
        let mut contract: Contract = env::state_read().expect("Market state is missing");
        require!(
            matches!(contract.state_version, 3 | MARKET_STATE_VERSION),
            "Unsupported Market state version"
        );
        contract.state_version = MARKET_STATE_VERSION;
        let pending =
            read_raw::<PendingCodeUpgrade>(CODE_UPGRADE_KEY).expect("Code upgrade is not pending");
        env::storage_remove(CODE_UPGRADE_KEY);
        emit_market_event(
            "code_upgraded",
            &format!("governance:code_upgraded:{}", pending.code_sha256),
            near_sdk::serde_json::json!({
                "code_sha256": pending.code_sha256,
                "state_version": contract.state_version,
            }),
        );
        contract
    }

    pub fn get_pending_code_upgrade(&self) -> Option<PendingCodeUpgrade> {
        read_raw(CODE_UPGRADE_KEY)
    }

    pub fn get_governance_timelocks(&self) -> GovernanceTimelocks {
        let unfreeze = read_raw::<u64>(BRIDGE_UNFREEZE_REQUEST_KEY);
        let unpause = read_raw::<u64>(NEW_PURCHASES_UNPAUSE_REQUEST_KEY);
        GovernanceTimelocks {
            role_rotation_delay_ms: U64(self.governance_delay_ms(MAINNET_ROLE_ROTATION_DELAY_MS)),
            bridge_rotation_delay_ms: U64(
                self.governance_delay_ms(MAINNET_BRIDGE_ROTATION_DELAY_MS)
            ),
            reopen_delay_ms: U64(self.governance_delay_ms(MAINNET_REOPEN_DELAY_MS)),
            code_upgrade_delay_ms: U64(self.governance_delay_ms(MAINNET_CODE_UPGRADE_DELAY_MS)),
            bridge_rotation_executable_at_ms: self
                .bridge_rotation_proposed_at_ms
                .map(|at| U64(self.bridge_rotation_executable_at_ms(at))),
            bridge_unfreeze_requested_at_ms: unfreeze.map(U64),
            bridge_unfreeze_executable_at_ms: unfreeze
                .map(|at| U64(self.reopen_executable_at_ms(at))),
            new_purchases_unpause_requested_at_ms: unpause.map(U64),
            new_purchases_unpause_executable_at_ms: unpause
                .map(|at| U64(self.reopen_executable_at_ms(at))),
        }
    }

    pub fn get_pending_role_rotation(&self, role: GovernanceRole) -> Option<PendingRoleRotation> {
        read_raw(&role_rotation_key(role))
    }

    pub fn create_paid_job(&mut self, request: PaidJobRequest) -> MediaJob {
        require!(
            !self.direct_studio_enabled(),
            "Direct Studio approval required"
        );
        require!(
            self.public_testnet_beta_state().is_none(),
            "Public beta requires a sponsored upload quote"
        );
        let fee_usd_micro = upload_fee_usdc(request.expected_source_bytes.0);
        self.create_usdc_paid_job(request, fee_usd_micro, None)
    }

    fn create_usdc_paid_job(
        &mut self,
        request: PaidJobRequest,
        fee_usd_micro: u128,
        fee_quote_hash: Option<String>,
    ) -> MediaJob {
        require!(
            env::predecessor_account_id() == self.usdc_contract_id(),
            "Paid jobs must be created through USDC ft_transfer_call"
        );
        require!(!self.new_purchases_paused(), "New purchases are paused");
        assert_paid_job_request(&request);
        require!(
            self.media_jobs.get(&request.job_id).is_none(),
            "Media job already exists"
        );

        let job = MediaJob {
            job_id: request.job_id.clone(),
            creator_id: request.creator_id,
            profile_id: request.profile_id,
            profile_config_sha256: request.profile_config_sha256,
            title: request.title,
            price_usdc: request.price_usdc,
            expected_source_bytes: request.expected_source_bytes,
            generation: 1,
            status: MediaJobStatus::Authorized,
            created_at_ms: env::block_timestamp_ms(),
            published_at_ms: None,
            fee_asset: FeeAsset::Usdc,
            fee_amount: U128(fee_usd_micro),
            fee_usd_micro: U128(fee_usd_micro),
            upload_public_key: request.upload_public_key,
            upload_key_expires_at_ms: request.upload_key_expires_at_ms,
            fee_quote_hash,
        };
        self.media_jobs.insert(&job.job_id, &job);
        emit_media_job_authorized(&job);
        job
    }

    #[payable]
    pub fn create_paid_job_near(
        &mut self,
        request: PaidJobRequest,
        quote: CreatorFeeQuote,
        quote_signature: Base64VecU8,
    ) -> PromiseOrValue<MediaJob> {
        require!(
            self.public_testnet_beta_state().is_none(),
            "Native NEAR upload is disabled for public beta"
        );
        require!(
            env::predecessor_account_id() == request.creator_id,
            "Creator mismatch"
        );
        self.verify_creator_fee_quote(&request, &quote, &quote_signature.0);
        let deposit = env::attached_deposit().as_yoctonear();
        require!(
            deposit == quote.fee_near_yocto.0,
            "Incorrect creator upload fee"
        );

        if let Some(existing) = self.media_jobs.get(&request.job_id) {
            require!(
                job_matches_request(&existing, &request, &quote),
                "Conflicting paid job replay"
            );
            return PromiseOrValue::Promise(
                Promise::new(request.creator_id).transfer(NearToken::from_yoctonear(deposit)),
            );
        }

        require!(!self.new_purchases_paused(), "New purchases are paused");
        require!(
            !self.direct_studio_enabled(),
            "Direct Studio approval required"
        );
        assert_paid_job_request(&request);
        let job = MediaJob {
            job_id: request.job_id.clone(),
            creator_id: request.creator_id,
            profile_id: request.profile_id,
            profile_config_sha256: request.profile_config_sha256,
            title: request.title,
            price_usdc: request.price_usdc,
            expected_source_bytes: request.expected_source_bytes,
            generation: 1,
            status: MediaJobStatus::Authorized,
            created_at_ms: env::block_timestamp_ms(),
            published_at_ms: None,
            fee_asset: FeeAsset::Near,
            fee_amount: quote.fee_near_yocto,
            fee_usd_micro: quote.fee_usd_micro,
            upload_public_key: request.upload_public_key,
            upload_key_expires_at_ms: request.upload_key_expires_at_ms,
            fee_quote_hash: Some(quote.quote_id),
        };
        self.media_jobs.insert(&job.job_id, &job);
        self.platform_near_balance = self
            .platform_near_balance
            .checked_add(deposit)
            .expect("Platform NEAR balance overflow");
        emit_media_job_authorized(&job);
        PromiseOrValue::Value(job)
    }

    /// Opt-in for a testnet Market with dedicated card clients. Previously issued jobs
    /// retain their original authority, even if they have not installed their first key.
    pub fn enable_direct_studio(&mut self) {
        self.assert_admin();
        require!(
            self.network_id() == "testnet",
            "Direct Studio is testnet only"
        );
        require!(self.new_purchases_paused(), "New purchases must be paused");
        require!(
            self.public_testnet_beta_state().is_none(),
            "Public beta already started"
        );
        require!(
            !self.direct_studio_enabled(),
            "Direct Studio already enabled"
        );
        env::storage_write(DIRECT_STUDIO_KEY, &[1]);
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        emit_governance_event(
            "direct_studio_enabled",
            near_sdk::serde_json::json!({ "actor_id": env::predecessor_account_id() }),
        );
    }

    pub fn direct_studio_enabled(&self) -> bool {
        env::current_account_id().as_str().ends_with(".testnet")
            && env::storage_has_key(DIRECT_STUDIO_KEY)
    }

    pub fn is_direct_studio_job(&self, job_id: String) -> bool {
        assert_identifier("job_id", &job_id);
        is_direct_job(&job_id)
    }

    /// A null authority means the creator has not enrolled a recovery key.
    pub fn get_studio_authority(&self, creator_id: AccountId) -> Option<StudioAuthority> {
        studio_authority(&creator_id)
    }

    /// A public mode marker contains no Google identifier or credential.
    pub fn is_google_studio_recovery(&self, creator_id: AccountId) -> bool {
        self.direct_studio_enabled() && env::storage_has_key(&studio_google_key(&creator_id))
    }

    /// Resolve the stable creator before accepting Studio signatures off chain.
    /// A retired key or a recovery-only key must never fall back to its own hash.
    pub fn resolve_studio_creator(&self, creator_public_key: String) -> Option<AccountId> {
        if !self.direct_studio_enabled() {
            return None;
        }
        resolve_studio_key(&creator_public_key).map(|(creator, _)| creator)
    }

    pub fn can_enroll_studio_recovery(&self, creator_id: AccountId) -> bool {
        self.direct_studio_enabled()
            && !self.new_purchases_paused()
            && env::storage_has_key(&studio_wallet_key(&creator_id))
            && studio_authority(&creator_id).is_none()
            && !env::storage_has_key(&studio_google_key(&creator_id))
    }

    pub fn is_studio_key_available(&self, public_key: String) -> bool {
        if !self.direct_studio_enabled() {
            return false;
        }
        let key = parse_ed25519_key(&public_key);
        let candidate = studio_key_id(&public_key);
        valid_studio_key(key)
            && !env::storage_has_key(&studio_signer_key(&candidate))
            && !env::storage_has_key(&studio_wallet_key(&candidate))
            && studio_authority(&candidate).is_none()
    }

    /// A current browser and an independent recovery credential must both approve.
    /// The relayer cannot enroll a key with only the creator's public data.
    pub fn enroll_studio_recovery(
        &mut self,
        creator_public_key: String,
        recovery_public_key: String,
        expires_at_ms: U64,
        signature: String,
        recovery_signature: String,
    ) {
        self.enroll_studio_authority(
            StudioRecovery::Passkey,
            creator_public_key,
            recovery_public_key,
            expires_at_ms,
            signature,
            recovery_signature,
        );
    }

    /// Both keys approve the managed recovery policy. An existing passkey
    /// authority cannot be switched to this policy by either party.
    pub fn enroll_google_studio(
        &mut self,
        creator_public_key: String,
        recovery_public_key: String,
        expires_at_ms: U64,
        signature: String,
        recovery_signature: String,
    ) {
        self.enroll_studio_authority(
            StudioRecovery::Google,
            creator_public_key,
            recovery_public_key,
            expires_at_ms,
            signature,
            recovery_signature,
        );
    }

    /// Replace the signing authority, never the creator identity, recovery key or payee.
    pub fn recover_studio(
        &mut self,
        creator_id: AccountId,
        epoch: u32,
        new_public_key: String,
        expires_at_ms: U64,
        signature: String,
        new_signature: String,
    ) {
        require!(
            self.direct_studio_enabled() && !self.new_purchases_paused(),
            "Studio recovery unavailable"
        );
        let mut authority = studio_authority(&creator_id).expect("Studio recovery not enrolled");
        require!(
            authority.epoch == epoch && epoch < MAX_STUDIO_RECOVERIES,
            "Invalid Studio epoch"
        );
        let (new_id, next) = self.unused_studio_key(&new_public_key);
        let expiry = expires_at_ms.0.to_string();
        parse_signature_expiry_within(&expiry, env::block_timestamp_ms(), STUDIO_BIND_TTL_MS);
        let message = signed_lines(&[
            STUDIO_DOMAIN,
            &self.network_id(),
            env::current_account_id().as_str(),
            "recover_studio",
            creator_id.as_str(),
            &epoch.to_string(),
            &authority.creator_public_key,
            &new_public_key,
            &expiry,
        ]);
        verify_ed25519(
            &signature,
            &message,
            &parse_ed25519_key(&authority.recovery_public_key),
            "Invalid recovery approval",
        );
        verify_ed25519(
            &new_signature,
            &message,
            &next,
            "Invalid new Studio approval",
        );
        authority.creator_public_key = new_public_key;
        authority.epoch += 1;
        write_raw(&studio_signer_key(&new_id), &creator_id);
        write_raw(&studio_authority_key(&creator_id), &authority);
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        emit_market_event(
            "studio_key_rotated",
            &format!("studio-rotation:{creator_id}:{}", authority.epoch),
            near_sdk::serde_json::json!({"account_id": creator_id, "epoch": authority.epoch}),
        );
    }

    /// Preflight for the payment service. Returns USD cents, including the started GB.
    pub fn get_card_upload_fee(&self, request: CardUploadRequest, operator_id: AccountId) -> U128 {
        require!(
            operator_id == self.payment_operator_id,
            "Wrong payment operator"
        );
        require!(!self.new_purchases_paused(), "New purchases are paused");
        require!(
            self.public_testnet_beta_state().is_none(),
            "Public beta requires a sponsored upload quote"
        );
        assert_identifier("job_id", &request.job_id);
        if self.direct_studio_enabled() {
            assert_sha256("creator_id", request.creator_id.as_str());
            if let Some(owner) = read_raw::<AccountId>(&studio_signer_key(&request.creator_id)) {
                require!(owner == request.creator_id, "Reserved Studio key");
            }
        }
        require!(
            self.media_jobs.get(&request.job_id).is_none(),
            "Media job already exists"
        );
        assert_title(&request.title);
        assert_profile(PROFILE, &request.profile_config_sha256);
        require!(
            request.price_usdc.0 >= MIN_TICKET_PRICE_USDC,
            "Invalid ticket price"
        );
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        U128(upload_fee_usdc(request.expected_source_bytes.0) / 10_000)
    }

    /// The operator reserves a job without a usable upload key. Pin its authorization
    /// mode now, before the creator authorizes the first upload.
    pub fn issue_card_upload(
        &mut self,
        request: CardUploadRequest,
        payment_reference_hmac: String,
        gross_minor: U128,
        currency: String,
    ) -> MediaJob {
        let cents = self.get_card_upload_fee(request.clone(), env::predecessor_account_id());
        require!(
            currency == "USD" && cents == gross_minor,
            "Incorrect card upload fee"
        );
        assert_sha256("payment_reference_hmac", &payment_reference_hmac);
        require!(
            !self.card_references.contains(&payment_reference_hmac),
            "Payment reference already used"
        );
        let job = MediaJob {
            creator_id: request.creator_id,
            job_id: request.job_id,
            title: request.title,
            price_usdc: request.price_usdc,
            profile_id: PROFILE.into(),
            profile_config_sha256: request.profile_config_sha256,
            expected_source_bytes: request.expected_source_bytes,
            generation: 1,
            status: MediaJobStatus::Authorized,
            created_at_ms: env::block_timestamp_ms(),
            published_at_ms: None,
            fee_asset: FeeAsset::CardUsd,
            fee_amount: cents,
            fee_usd_micro: U128(cents.0 * 10_000),
            fee_quote_hash: Some(payment_reference_hmac.clone()),
            upload_public_key: String::new(),
            upload_key_expires_at_ms: U64(0),
        };
        self.card_references.insert(&payment_reference_hmac);
        if self.direct_studio_enabled() {
            env::storage_write(&direct_job_key(&job.job_id), &[1]);
            // Reserve a first paid creator ID even before the first upload is activated.
            write_raw(&studio_signer_key(&job.creator_id), &job.creator_id);
        }
        self.media_jobs.insert(&job.job_id, &job);
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        emit_media_job_authorized(&job);
        job
    }

    /// A reversal cannot silently take down an existing publication or its viewers' tickets.
    pub fn void_card_upload(
        &mut self,
        job_id: String,
        payment_reference_hmac: String,
        reason: String,
    ) {
        require!(
            env::predecessor_account_id() == self.payment_operator_id,
            "Wrong payment operator"
        );
        require!(!self.new_purchases_paused(), "New purchases are paused");
        require!(
            matches!(reason.as_str(), "refund" | "chargeback"),
            "Invalid void reason"
        );
        let mut job = self.media_jobs.get(&job_id).expect("Media job not found");
        require!(
            job.fee_asset == FeeAsset::CardUsd
                && job.fee_quote_hash.as_ref() == Some(&payment_reference_hmac),
            "Wrong card upload"
        );
        require!(
            job.status == MediaJobStatus::Authorized,
            "Upload no longer open"
        );
        job.status = MediaJobStatus::Voided;
        self.media_jobs.insert(&job_id, &job);
        emit_market_event(
            "media_job_card_voided",
            &format!("job:{job_id}:voided"),
            near_sdk::serde_json::json!({
                "job_id": job_id, "account_id": job.creator_id, "reason": reason,
            }),
        );
    }

    /// A public relay can submit the first card activation or a replacement for either
    /// direct rail. It cannot choose a key, paid order or creator.
    pub fn activate_card_upload(
        &mut self,
        job_id: String,
        creator_public_key: String,
        new_public_key: String,
        expires_at_ms: U64,
        signature: String,
    ) -> MediaJob {
        require!(self.direct_studio_enabled(), "Direct Studio disabled");
        assert_identifier("job_id", &job_id);
        require!(is_direct_job(&job_id), "Not a direct Studio job");
        let job = self.media_jobs.get(&job_id).expect("Media job not found");
        require!(
            job.status == MediaJobStatus::Authorized,
            "Studio upload is not open"
        );
        let reference = match (&job.fee_asset, job.fee_quote_hash.as_deref()) {
            (FeeAsset::CardUsd, Some(reference)) => reference,
            (FeeAsset::Usdc, None) if !job.upload_public_key.is_empty() => "USDC",
            _ => env::panic_str("Invalid Studio upload fee"),
        };
        let (creator_id, key) = studio_identity(&creator_public_key);
        require!(creator_id == job.creator_id, "Wrong Studio creator");
        require!(
            new_public_key != creator_public_key && new_public_key != job.upload_public_key,
            "A new per-job upload key is required"
        );
        parse_ed25519_key(&new_public_key);
        let expiry = expires_at_ms.0.to_string();
        parse_signature_expiry_within(&expiry, env::block_timestamp_ms(), STUDIO_UPLOAD_TTL_MS);
        let epoch = studio_epoch(&creator_id);
        let stale = upload_epoch(&job_id) != epoch;
        // A stale job requires a new approval from a never-before-used Studio key.
        // Keep expiries increasing even across recovery so a delayed Bridge
        // submission never becomes current again after A -> B -> A.
        require!(
            expires_at_ms.0 > job.upload_key_expires_at_ms.0,
            "Stale upload approval"
        );
        // Empty previous key for a first installation or a revoked job from an older epoch.
        let message = [
            STUDIO_DOMAIN,
            &self.network_id(),
            env::current_account_id().as_str(),
            "activate_card_upload",
            creator_id.as_str(),
            &job_id,
            reference,
            if stale { "" } else { &job.upload_public_key },
            &new_public_key,
            &expiry,
        ]
        .join("\n");
        verify_ed25519(&signature, &message, &key, "Invalid Studio upload approval");
        let job = self.install_upload_key(job, new_public_key, expires_at_ms);
        record_upload_epoch(&job.job_id, epoch);
        // No free account registration. At most one slot per creator of a paid job.
        let slot = studio_wallet_key(&creator_id);
        if !env::storage_has_key(&slot) {
            write_raw(&slot, &None::<AccountId>);
        }
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        job
    }

    /// Bind once, with both a fresh Studio signature and a direct wallet transaction.
    /// This authorizes future USDC sales. It never moves or assigns an existing balance.
    #[payable]
    pub fn bind_creator_wallet(
        &mut self,
        creator_public_key: String,
        expires_at_ms: U64,
        signature: String,
    ) {
        require!(
            env::attached_deposit() == NearToken::from_yoctonear(1),
            "Attach exactly 1 yoctoNEAR"
        );
        let wallet = env::predecessor_account_id();
        require!(
            wallet == env::signer_account_id(),
            "Direct wallet transaction required"
        );
        let (creator_id, key) = studio_identity(&creator_public_key);
        require!(
            wallet != creator_id && wallet != env::current_account_id(),
            "Invalid payout wallet"
        );
        require!(
            self.can_bind_creator_wallet(creator_id.clone()),
            "Studio wallet binding unavailable"
        );
        let expiry = expires_at_ms.0.to_string();
        parse_signature_expiry_within(&expiry, env::block_timestamp_ms(), STUDIO_BIND_TTL_MS);
        let message = signed_lines(&[
            STUDIO_DOMAIN,
            &self.network_id(),
            env::current_account_id().as_str(),
            "bind_creator_wallet",
            creator_id.as_str(),
            wallet.as_str(),
            &expiry,
        ]);
        verify_ed25519(&signature, &message, &key, "Invalid Studio wallet approval");
        write_raw(&studio_wallet_key(&creator_id), &Some(wallet.clone()));
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        emit_market_event(
            "creator_wallet_bound",
            &format!("studio-wallet:{creator_id}"),
            near_sdk::serde_json::json!({"account_id": creator_id, "wallet_id": wallet}),
        );
    }

    pub fn can_bind_creator_wallet(&self, creator_id: AccountId) -> bool {
        self.direct_studio_enabled()
            && !self.new_purchases_paused()
            && read_raw::<Option<AccountId>>(&studio_wallet_key(&creator_id)) == Some(None)
            // A managed replacement can publish but must never pick a first payee.
            // Only the original key may bind before recovery. Passkey policy is unchanged.
            && (!env::storage_has_key(&studio_google_key(&creator_id))
                || studio_authority(&creator_id).is_some_and(|authority| authority.epoch == 0))
    }

    pub fn get_creator_wallet(&self, creator_id: AccountId) -> Option<AccountId> {
        read_raw::<Option<AccountId>>(&studio_wallet_key(&creator_id)).flatten()
    }

    pub fn replace_upload_key(
        &mut self,
        job_id: String,
        new_public_key: String,
        expires_at_ms: U64,
    ) -> MediaJob {
        require!(!is_direct_job(&job_id), "Direct Studio approval required");
        let job = self.media_jobs.get(&job_id).expect("Media job not found");
        require!(
            env::predecessor_account_id() == job.creator_id,
            "Only the creator can replace the upload key"
        );
        self.install_upload_key(job, new_public_key, expires_at_ms)
    }

    fn install_upload_key(
        &mut self,
        mut job: MediaJob,
        new_public_key: String,
        expires_at_ms: U64,
    ) -> MediaJob {
        let job_id = &job.job_id;
        require!(
            job.status == MediaJobStatus::Authorized,
            "Published media jobs cannot replace upload keys"
        );
        assert_upload_key(&new_public_key, expires_at_ms.0);
        if let Some(marker) = self.public_testnet_beta_job(job_id) {
            require!(
                expires_at_ms.0 <= marker.deadline_at_ms.0,
                "Upload key exceeds public beta job deadline"
            );
        }
        job.upload_public_key = new_public_key;
        job.upload_key_expires_at_ms = expires_at_ms;
        self.media_jobs.insert(job_id, &job);
        let upload_public_key_sha256 = hex_sha256(job.upload_public_key.as_bytes());
        let event_id = if job.fee_asset == FeeAsset::CardUsd || is_direct_job(job_id) {
            // Even repeated installations of the same key need distinct, bounded catalog IDs.
            let next = read_raw::<u64>(CARD_UPLOAD_KEY_SEQUENCE)
                .unwrap_or(0)
                .checked_add(1)
                .expect("Key sequence overflow");
            write_raw(CARD_UPLOAD_KEY_SEQUENCE, &next);
            if job.fee_asset == FeeAsset::CardUsd {
                format!("card-upload-key:{next}")
            } else {
                format!("studio-upload-key:{next}")
            }
        } else {
            format!(
                "job:{}:{}:upload-key:{}",
                job.job_id, job.generation, upload_public_key_sha256
            )
        };
        emit_market_event(
            "media_job_upload_key_replaced",
            &event_id,
            near_sdk::serde_json::json!({
                "account_id": job.creator_id,
                "job_id": job.job_id,
                "generation": job.generation,
                "upload_public_key_sha256": upload_public_key_sha256,
                "upload_key_expires_at_ms": job.upload_key_expires_at_ms,
            }),
        );
        job
    }

    pub fn rotate_quote_public_key(&mut self, version: u32, public_key: Base64VecU8) {
        require!(
            env::predecessor_account_id() == self.platform_account_id,
            "Only the platform account can rotate quote keys"
        );
        require!(
            version
                == self
                    .quote_key_version
                    .checked_add(1)
                    .expect("Quote key version overflow"),
            "Quote key version must increase by one"
        );
        require!(public_key.0.len() == 32, "Quote public key must be Ed25519");
        self.quote_key_version = version;
        self.quote_public_key = public_key.0;
        emit_market_event(
            "quote_key_rotated",
            &format!("quote-key:{version}"),
            near_sdk::serde_json::json!({
                "account_id": env::predecessor_account_id(),
                "quote_key_version": version,
                "quote_public_key_sha256": hex_sha256(&self.quote_public_key),
            }),
        );
    }

    pub fn restart_paid_job(
        &mut self,
        job_id: String,
        expected_source_bytes: U128,
        profile_id: String,
        profile_config_sha256: String,
    ) -> MediaJob {
        let mut job = self.media_jobs.get(&job_id).expect("Media job not found");
        require!(
            job.fee_asset != FeeAsset::CardUsd && !is_direct_job(&job_id),
            "Resume the existing upload"
        );
        require!(
            self.public_testnet_beta_job(&job_id).is_none(),
            "Public beta jobs cannot restart"
        );
        require!(
            env::predecessor_account_id() == job.creator_id,
            "Only the creator can restart a media job"
        );
        require!(
            job.status == MediaJobStatus::Authorized,
            "Published media jobs cannot restart"
        );
        assert_source_bytes(expected_source_bytes.0);
        assert_profile(&profile_id, &profile_config_sha256);
        require!(
            job.expected_source_bytes == expected_source_bytes,
            "A retry must keep the original source byte count"
        );

        job.generation = job.generation.checked_add(1).expect("Generation overflow");
        job.profile_id = profile_id;
        job.profile_config_sha256 = profile_config_sha256;
        self.media_jobs.insert(&job_id, &job);
        job
    }

    pub fn finalize_publication(&mut self, submission: PublicationSubmission) -> Publication {
        self.assert_bridge();
        require!(
            submission.availability == PublicationAvailability::Active,
            "Initial publication availability must be active"
        );
        assert_profile(&submission.profile_id, &submission.profile_config_sha256);
        assert_sha256("asset_id_hash", &submission.asset_id_hash);
        assert_playback_id(&submission.playback_id);
        assert_sha256("project_id_hash", &submission.project_id_hash);
        if let Some(fingerprint) = &submission.provider_source_fingerprint {
            assert_sha256("provider_source_fingerprint", fingerprint);
        }
        require!(submission.ready_at_ms.0 > 0, "ready_at_ms must be positive");

        let mut job = self.job_for_generation(&submission.job_id, submission.generation);
        require!(
            !stale_studio_upload(&job),
            "Studio reauthorization required"
        );
        require!(
            job.status != MediaJobStatus::Voided && !job.upload_public_key.is_empty(),
            "Upload not activated"
        );
        require!(
            job.creator_id == submission.creator_id,
            "Media job creator mismatch"
        );
        require!(
            job.expected_source_bytes == submission.expected_source_bytes,
            "Expected source byte mismatch"
        );
        require!(
            submission.verified_source_bytes == submission.expected_source_bytes,
            "Verified source byte mismatch"
        );
        require!(
            job.profile_id == submission.profile_id,
            "Media job profile mismatch"
        );
        require!(
            job.profile_config_sha256 == submission.profile_config_sha256,
            "Media job profile configuration mismatch"
        );

        if let Some(existing) = self.publications.get(&submission.job_id) {
            require!(
                publication_matches(&existing, &submission),
                "Conflicting finalize request"
            );
            return existing;
        }

        if is_direct_job(&job.job_id) {
            // The Bridge may have started finalization before a recovery or key replacement.
            // Bind the asset to the exact approval it verified, even if a key is reused later.
            let current = hex_sha256(
                format!(
                    "{}\n{}",
                    job.upload_public_key, job.upload_key_expires_at_ms.0
                )
                .as_bytes(),
            );
            require!(
                submission.studio_upload_key_hash.as_ref() == Some(&current),
                "Stale Studio upload"
            );
        }

        if self.public_testnet_beta_state().is_some() {
            require!(
                self.active_public_testnet_beta().is_some(),
                "Public beta is not active"
            );
            let marker = self.require_public_testnet_beta_job(&job);
            require!(
                env::block_timestamp_ms() <= marker.deadline_at_ms.0,
                "Public beta job deadline expired"
            );
        }

        self.bind_identity(
            &self.asset_bindings,
            &submission.asset_id_hash,
            &submission.job_id,
            "asset_id_hash",
        );
        self.bind_identity(
            &self.playback_bindings,
            &submission.playback_id,
            &submission.job_id,
            "playback_id",
        );

        let published_at_ms = env::block_timestamp_ms();
        let publication = Publication {
            publication_id: submission.job_id.clone(),
            creator_id: submission.creator_id,
            title: job.title.clone(),
            price_usdc: job.price_usdc,
            generation: submission.generation,
            expected_source_bytes: submission.expected_source_bytes,
            profile_id: submission.profile_id,
            profile_config_sha256: submission.profile_config_sha256,
            asset_id_hash: submission.asset_id_hash.clone(),
            playback_id: submission.playback_id.clone(),
            project_id_hash: submission.project_id_hash,
            verified_source_bytes: submission.verified_source_bytes,
            provider_source_fingerprint: submission.provider_source_fingerprint,
            ready_at_ms: submission.ready_at_ms,
            published_availability: submission.availability.clone(),
            availability: submission.availability,
            published_at_ms,
        };
        job.status = MediaJobStatus::Published;
        job.published_at_ms = Some(published_at_ms);
        self.media_jobs.insert(&submission.job_id, &job);
        self.publications.insert(&submission.job_id, &publication);
        let next_count = self
            .publication_count
            .checked_add(1)
            .expect("Publication count overflow");
        self.publication_ids
            .insert(&self.publication_count, &submission.job_id);
        self.publication_count = next_count;
        self.asset_bindings
            .insert(&submission.asset_id_hash, &submission.job_id);
        self.playback_bindings
            .insert(&submission.playback_id, &submission.job_id);
        if self.public_testnet_beta_state().is_some() {
            self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        }
        emit_market_event(
            "publication_finalized",
            &format!(
                "publication:{}:{}:finalized",
                publication.publication_id, publication.generation
            ),
            near_sdk::serde_json::json!({
                "account_id": publication.creator_id,
                "publication_id": publication.publication_id,
                "job_id": submission.job_id,
                "generation": publication.generation,
                "title": publication.title,
                "playback_id": publication.playback_id,
                "published_at_ms": publication.published_at_ms,
                "asset": "USDC",
                "amount": publication.price_usdc,
                "availability": publication.availability,
            }),
        );
        publication
    }

    pub fn suspend_sales(&mut self, publication_id: String) -> Publication {
        self.assert_bridge();
        let mut publication = self
            .publications
            .get(&publication_id)
            .expect("Publication not found");
        if self.active_public_testnet_beta().is_some() {
            let job = self
                .media_jobs
                .get(&publication_id)
                .expect("Media job not found");
            self.require_public_testnet_beta_job(&job);
        }
        require!(
            publication.availability != PublicationAvailability::Takedown,
            "Takedown publication cannot change through sales suspension"
        );
        if publication.availability == PublicationAvailability::SalesSuspended {
            return publication;
        }
        publication.availability = PublicationAvailability::SalesSuspended;
        self.publications.insert(&publication_id, &publication);
        emit_market_event(
            "publication_sales_suspended",
            &format!("publication:{publication_id}:sales-suspended"),
            near_sdk::serde_json::json!({
                "account_id": publication.creator_id,
                "publication_id": publication_id,
                "generation": publication.generation,
                "availability": publication.availability,
            }),
        );
        publication
    }

    pub fn takedown_publication(
        &mut self,
        publication_id: String,
        reason_code: String,
        incident_id: String,
        evidence_sha256: String,
        effective_at_ms: U64,
    ) -> Publication {
        self.assert_takedown_authority();
        require!(
            matches!(
                reason_code.as_str(),
                "PUBLIC_MEDIA_EXPOSURE"
                    | "LEGAL_REQUIREMENT"
                    | "KEY_COMPROMISE"
                    | "GOVERNANCE_DECISION"
            ),
            "Unsupported takedown reason"
        );
        assert_identifier("incident_id", &incident_id);
        assert_sha256("evidence_sha256", &evidence_sha256);
        require!(
            effective_at_ms.0 > 0 && effective_at_ms.0 <= env::block_timestamp_ms(),
            "Takedown effective time must have arrived"
        );
        let mut publication = self
            .publications
            .get(&publication_id)
            .expect("Publication not found");
        if publication.availability == PublicationAvailability::Takedown {
            let existing = self
                .takedowns
                .get(&publication_id)
                .expect("Takedown record missing");
            require!(
                existing.reason_code == reason_code
                    && existing.incident_id == incident_id
                    && existing.evidence_sha256 == evidence_sha256
                    && existing.effective_at_ms == effective_at_ms,
                "Conflicting takedown request"
            );
            return publication;
        }
        require!(
            matches!(
                publication.availability,
                PublicationAvailability::Active | PublicationAvailability::SalesSuspended
            ),
            "Publication cannot transition to takedown"
        );
        let record = TakedownRecord {
            publication_id: publication_id.clone(),
            reason_code,
            incident_id,
            evidence_sha256,
            effective_at_ms,
            recorded_at_ms: U64(env::block_timestamp_ms()),
        };
        publication.availability = PublicationAvailability::Takedown;
        self.publications.insert(&publication_id, &publication);
        self.takedowns.insert(&publication_id, &record);
        emit_market_event(
            "publication_takedown",
            &format!(
                "publication:{publication_id}:takedown:{}",
                record.incident_id
            ),
            near_sdk::serde_json::json!({
                "account_id": publication.creator_id,
                "publication_id": publication_id,
                "generation": publication.generation,
                "reason_code": record.reason_code,
                "incident_id": record.incident_id,
                "evidence_sha256": record.evidence_sha256,
                "effective_at_ms": record.effective_at_ms,
                "availability": publication.availability,
            }),
        );
        publication
    }

    /// The bound wallet pays for this specific Studio-signed job. No sponsor or
    /// playback delegation is accepted. A retry can never charge the same job twice.
    fn create_studio_job(
        &mut self,
        sender_id: AccountId,
        amount: U128,
        msg: StudioUploadMessage,
    ) -> PromiseOrValue<U128> {
        require!(msg.action == "create_studio_job", "Invalid Studio action");
        assert_identifier("job_id", &msg.job_id);
        if !self.direct_studio_enabled()
            || self.new_purchases_paused()
            || self.media_jobs.get(&msg.job_id).is_some()
        {
            return PromiseOrValue::Value(amount);
        }
        let (creator, key) = studio_identity(&msg.creator_public_key);
        require!(
            self.get_creator_wallet(creator.clone()).as_ref() == Some(&sender_id),
            "Only the bound wallet may pay for a Studio upload"
        );
        let bytes = parse_canonical_decimal(
            "expected_source_bytes",
            &msg.expected_source_bytes,
            PAID_SOURCE_MAX_BYTES,
        );
        require!(
            amount.0 == upload_fee_usdc(bytes),
            "Incorrect creator upload fee"
        );
        let price = parse_canonical_decimal("price_usdc", &msg.price_usdc, u128::MAX);
        let expiry = parse_signature_expiry_within(
            &msg.upload_key_expires_at_ms,
            env::block_timestamp_ms(),
            STUDIO_UPLOAD_TTL_MS,
        );
        require!(
            msg.upload_public_key != msg.creator_public_key,
            "Separate upload key required"
        );
        parse_ed25519_key(&msg.upload_public_key);
        assert_title(&msg.title);
        require!(
            !msg.title.chars().any(char::is_control),
            "Invalid Studio title"
        );
        let message = signed_lines(&[
            STUDIO_DOMAIN,
            &self.network_id(),
            env::current_account_id().as_str(),
            &msg.action,
            creator.as_str(),
            sender_id.as_str(),
            &msg.job_id,
            &hex_sha256(msg.title.as_bytes()),
            &msg.price_usdc,
            &msg.expected_source_bytes,
            &msg.profile_id,
            &msg.profile_config_sha256,
            &msg.upload_public_key,
            &msg.upload_key_expires_at_ms,
            &amount.0.to_string(),
        ]);
        verify_ed25519(
            &msg.creator_signature,
            &message,
            &key,
            "Invalid Studio fee approval",
        );
        let request = PaidJobRequest {
            creator_id: creator,
            job_id: msg.job_id,
            title: msg.title,
            price_usdc: U128(price),
            expected_source_bytes: U128(bytes),
            profile_id: msg.profile_id,
            profile_config_sha256: msg.profile_config_sha256,
            upload_public_key: msg.upload_public_key,
            upload_key_expires_at_ms: U64(expiry),
        };
        let job = self.create_usdc_paid_job(request, amount.0, None);
        env::storage_write(&direct_job_key(&job.job_id), &[1]);
        record_upload_epoch(&job.job_id, studio_epoch(&job.creator_id));
        self.platform_balance = self
            .platform_balance
            .checked_add(amount.0)
            .expect("Platform balance overflow");
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        PromiseOrValue::Value(U128(0))
    }

    pub fn ft_on_transfer(
        &mut self,
        sender_id: AccountId,
        amount: U128,
        msg: String,
    ) -> PromiseOrValue<U128> {
        require!(
            env::predecessor_account_id() == self.usdc_contract_id(),
            "Only Circle USDC is accepted"
        );
        match transfer_action(&msg).as_deref() {
            Some(BUY_TICKET_V2_ACTION) => {
                let purchase: PurchaseMessageV2 =
                    near_sdk::serde_json::from_str(&msg).expect("Invalid ticket purchase message");
                return self.buy_ticket_v2(amount, purchase);
            }
            Some("create_studio_job") => {
                let request =
                    near_sdk::serde_json::from_str(&msg).expect("Invalid Studio upload message");
                return self.create_studio_job(sender_id, amount, request);
            }
            // Never invoke the permissive legacy decoder on a direct Market. It also
            // accepts positional arrays which the action probe cannot classify.
            _ if self.direct_studio_enabled() => return PromiseOrValue::Value(amount),
            _ => (),
        }
        let message: TransferMessage =
            near_sdk::serde_json::from_str(&msg).expect("Invalid purchase message");
        if let Some(session) = &message.playback_session {
            assert_playback_session(session);
        }

        if message.action.as_deref() == Some("create_paid_job") {
            require!(message.publication_id.is_none(), "Invalid paid job message");
            let expected_source_bytes = message
                .expected_source_bytes
                .expect("expected_source_bytes is required");
            let expected_fee = upload_fee_usdc(expected_source_bytes.0);
            let job_id = message.job_id.expect("job_id is required");
            let title = message.title.expect("title is required");
            let price_usdc = message.price_usdc.expect("price_usdc is required");
            let profile_id = message.profile_id.expect("profile_id is required");
            let profile_config_sha256 = message
                .profile_config_sha256
                .expect("profile_config_sha256 is required");
            let upload_public_key = message
                .upload_public_key
                .expect("upload_public_key is required");
            let upload_key_expires_at_ms = message
                .upload_key_expires_at_ms
                .expect("upload_key_expires_at_ms is required");
            let request = PaidJobRequest {
                creator_id: sender_id.clone(),
                job_id: job_id.clone(),
                title: title.clone(),
                price_usdc,
                expected_source_bytes,
                profile_id: profile_id.clone(),
                profile_config_sha256: profile_config_sha256.clone(),
                upload_public_key: upload_public_key.clone(),
                upload_key_expires_at_ms,
            };
            let quote = match (message.sponsor_quote, message.sponsor_quote_signature) {
                (None, None) => None,
                (Some(quote), Some(signature)) => {
                    self.verify_sponsored_upload_quote(&request, &quote, &signature.0);
                    Some(quote)
                }
                _ => env::panic_str("Incomplete sponsored upload quote"),
            };
            let public_beta = self.public_testnet_beta_state();
            if public_beta.is_some() && self.active_public_testnet_beta().is_none() {
                return PromiseOrValue::Value(amount);
            }
            if public_beta.is_some() && quote.is_none() {
                return PromiseOrValue::Value(amount);
            }
            let (expected_fee, quote_hash) = quote.as_ref().map_or((expected_fee, None), |quote| {
                (quote.total_fee_usdc.0, Some(quote.quote_id.clone()))
            });
            require!(amount.0 == expected_fee, "Incorrect creator upload fee");

            if let Some(existing) = self.media_jobs.get(&job_id) {
                require!(
                    usdc_job_matches_request(
                        &existing,
                        &request,
                        expected_fee,
                        quote_hash.as_deref()
                    ),
                    "Conflicting paid job replay"
                );
                if public_beta.is_some() {
                    self.require_public_testnet_beta_job(&existing);
                }
                return PromiseOrValue::Value(amount);
            }

            if self.new_purchases_paused() {
                return PromiseOrValue::Value(amount);
            }
            if public_beta.is_some() {
                self.admit_public_testnet_beta_job(
                    &request,
                    quote
                        .as_ref()
                        .expect("Public beta sponsor quote is required"),
                );
            }
            self.create_usdc_paid_job(request, expected_fee, quote_hash);
            self.platform_balance = self
                .platform_balance
                .checked_add(amount.0)
                .expect("Platform balance overflow");
            self.authorize_playback_device(&sender_id, message.playback_session);
            if public_beta.is_some() {
                self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
            }
            return PromiseOrValue::Value(U128(0));
        }

        env::panic_str("Unsupported transfer action")
    }

    pub fn withdraw_creator_balance(&mut self) -> Promise {
        let creator_id = env::predecessor_account_id();
        let amount = self.creator_balances.get(&creator_id).unwrap_or(0);
        require!(amount > 0, "No creator balance");
        self.creator_balances.insert(&creator_id, &0);
        let withdrawal_id = format!(
            "creator-withdrawal:{creator_id}:{amount}:{}",
            env::block_timestamp_ms()
        );
        emit_market_event(
            "creator_balance_withdrawal_started",
            &withdrawal_id,
            near_sdk::serde_json::json!({
                "account_id": creator_id,
                "asset": "USDC",
                "amount": amount.to_string(),
                "withdrawal_id": withdrawal_id,
            }),
        );

        self.ft_transfer(creator_id.clone(), amount, "creator payout")
            .then(
                Promise::new(env::current_account_id()).function_call(
                    "on_creator_withdraw".to_string(),
                    near_sdk::serde_json::to_vec(&CreatorWithdrawCallbackArgs {
                        creator_id,
                        amount: U128(amount),
                        withdrawal_id,
                    })
                    .expect("Failed to serialize callback"),
                    NearToken::from_yoctonear(0),
                    WITHDRAW_CALLBACK_GAS,
                ),
            )
    }

    pub fn withdraw_platform_balance(&mut self) -> Promise {
        require!(
            env::predecessor_account_id() == self.platform_account_id,
            "Only the platform account can withdraw"
        );
        let amount = self.platform_balance;
        require!(amount > 0, "No platform balance");
        self.platform_balance = 0;
        let withdrawal_id = format!(
            "platform-withdrawal:USDC:{amount}:{}",
            env::block_timestamp_ms()
        );
        emit_market_event(
            "platform_withdrawal_started",
            &withdrawal_id,
            near_sdk::serde_json::json!({
                "account_id": self.platform_account_id,
                "asset": "USDC",
                "amount": amount.to_string(),
                "withdrawal_id": withdrawal_id,
            }),
        );

        self.ft_transfer(
            self.platform_account_id.clone(),
            amount,
            "platform commission",
        )
        .then(
            Promise::new(env::current_account_id()).function_call(
                "on_platform_withdraw".to_string(),
                near_sdk::serde_json::to_vec(&PlatformWithdrawCallbackArgs {
                    amount: U128(amount),
                })
                .expect("Failed to serialize callback"),
                NearToken::from_yoctonear(0),
                WITHDRAW_CALLBACK_GAS,
            ),
        )
    }

    pub fn withdraw_platform_near(&mut self, amount: U128) -> Promise {
        require!(
            env::predecessor_account_id() == self.platform_account_id,
            "Only the platform account can withdraw"
        );
        require!(
            amount.0 > 0 && amount.0 <= self.platform_near_balance,
            "Insufficient platform NEAR balance"
        );
        let liquid = self.storage_reserve_status().reserve_headroom_yocto.0;
        require!(
            amount.0 <= liquid,
            "Withdrawal would consume storage stake or reserve"
        );
        self.platform_near_balance -= amount.0;
        let withdrawal_id = format!(
            "platform-withdrawal:NEAR:{}:{}",
            amount.0,
            env::block_timestamp_ms()
        );
        emit_market_event(
            "platform_withdrawal_started",
            &withdrawal_id,
            near_sdk::serde_json::json!({
                "account_id": self.platform_account_id,
                "asset": "NEAR",
                "amount": amount,
                "withdrawal_id": withdrawal_id,
            }),
        );
        Promise::new(self.platform_account_id.clone())
            .transfer(NearToken::from_yoctonear(amount.0))
            .then(
                Promise::new(env::current_account_id()).function_call(
                    "on_platform_near_withdraw".to_string(),
                    near_sdk::serde_json::to_vec(&NearWithdrawCallbackArgs { amount })
                        .expect("Failed to serialize callback"),
                    NearToken::from_yoctonear(0),
                    WITHDRAW_CALLBACK_GAS,
                ),
            )
    }

    #[private]
    pub fn on_creator_withdraw(
        &mut self,
        creator_id: AccountId,
        amount: U128,
        withdrawal_id: String,
    ) -> bool {
        require!(
            env::promise_results_count() == 1,
            "Expected one withdrawal result"
        );
        if near_sdk::is_promise_success() {
            emit_market_event(
                "creator_balance_withdrawal_succeeded",
                &withdrawal_id,
                near_sdk::serde_json::json!({
                    "account_id": creator_id,
                    "asset": "USDC",
                    "amount": amount,
                    "withdrawal_id": withdrawal_id,
                }),
            );
            return true;
        }
        let restored = self
            .creator_balances
            .get(&creator_id)
            .unwrap_or(0)
            .checked_add(amount.0)
            .expect("Creator balance overflow");
        self.creator_balances.insert(&creator_id, &restored);
        emit_market_event(
            "creator_balance_withdrawal_failed",
            &withdrawal_id,
            near_sdk::serde_json::json!({
                "account_id": creator_id,
                "asset": "USDC",
                "amount": amount,
                "withdrawal_id": withdrawal_id,
                "reason_code": "PROMISE_FAILED",
            }),
        );
        false
    }

    #[private]
    pub fn on_platform_withdraw(&mut self, amount: U128) -> bool {
        require!(
            env::promise_results_count() == 1,
            "Expected one withdrawal result"
        );
        if near_sdk::is_promise_success() {
            return true;
        }
        self.platform_balance = self
            .platform_balance
            .checked_add(amount.0)
            .expect("Platform balance overflow");
        false
    }

    #[private]
    pub fn on_platform_near_withdraw(&mut self, amount: U128) -> bool {
        require!(
            env::promise_results_count() == 1,
            "Expected one withdrawal result"
        );
        if near_sdk::is_promise_success() {
            return true;
        }
        self.platform_near_balance = self
            .platform_near_balance
            .checked_add(amount.0)
            .expect("Platform NEAR balance overflow");
        false
    }

    pub fn get_media_job(&self, job_id: String) -> Option<MediaJob> {
        let mut job = self.media_jobs.get(&job_id)?;
        // Revoke all open direct uploads in constant time. Preserve the paid job and history.
        if stale_studio_upload(&job) {
            job.upload_public_key.clear();
        }
        Some(job)
    }

    pub fn get_playback_device(
        &self,
        account_id: AccountId,
        session_public_key: String,
    ) -> Option<PlaybackDevice> {
        let devices: Vec<PlaybackDevice> =
            read_raw(&playback_devices_key(&account_id)).unwrap_or_default();
        devices.into_iter().find(|device| {
            device.session_public_key == session_public_key
                && device.expires_at_ms.0 > env::block_timestamp_ms()
        })
    }

    #[payable]
    pub fn activate_playback_device(
        &mut self,
        publication_id: String,
        playback_session: PlaybackSessionAuthorization,
    ) {
        require!(
            env::attached_deposit() == NearToken::from_yoctonear(1),
            "Attach exactly 1 yoctoNEAR"
        );
        let account_id = env::signer_account_id();
        require!(
            env::predecessor_account_id() == account_id,
            "Direct account transaction required"
        );
        require!(
            env::signer_account_pk().curve_type() == near_sdk::CurveType::ED25519,
            "Invalid authorizing key"
        );
        require!(!self.bridge_frozen, "Bridge is frozen");
        assert_playback_session(&playback_session);
        let publication = self
            .publications
            .get(&publication_id)
            .expect("Publication not found");
        require!(
            publication.availability != PublicationAvailability::Takedown,
            "Publication unavailable"
        );
        // Viewers play through ticket devices; account devices remain only for the creator's
        // own preview.
        require!(
            publication.creator_id == account_id,
            "Only the publication creator can activate an account device"
        );
        let signer_key = String::from(&env::signer_account_pk());
        if self
            .get_playback_device(
                account_id.clone(),
                playback_session.session_public_key.clone(),
            )
            .is_some_and(|device| {
                device.certificate_sha256 == playback_session.certificate_sha256
                    && device.authorizing_public_key.as_ref() == Some(&signer_key)
            })
        {
            return;
        }
        self.authorize_playback_device(&account_id, Some(playback_session));
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
    }

    fn authorize_playback_device(
        &mut self,
        account_id: &AccountId,
        authorization: Option<PlaybackSessionAuthorization>,
    ) {
        let Some(authorization) = authorization else {
            return;
        };
        let key = playback_devices_key(account_id);
        let now = env::block_timestamp_ms();
        let mut devices: Vec<PlaybackDevice> = read_raw(&key).unwrap_or_default();
        devices.retain(|device| {
            device.expires_at_ms.0 > now
                && device.session_public_key != authorization.session_public_key
        });
        // Insertion order is authorization order; reads never change it.
        if devices.len() == 3 {
            devices.remove(0);
        }
        devices.push(PlaybackDevice {
            session_public_key: authorization.session_public_key,
            certificate_sha256: authorization.certificate_sha256,
            authorized_at_ms: U64(now),
            expires_at_ms: U64(now
                .checked_add(PLAYBACK_DEVICE_LIFETIME_MS)
                .expect("Time overflow")),
            authorizing_public_key: (env::signer_account_id() == *account_id)
                .then(|| String::from(&env::signer_account_pk())),
        });
        write_raw(&key, &devices);
    }

    pub fn get_publication(&self, publication_id: String) -> Option<Publication> {
        self.publications.get(&publication_id)
    }

    pub fn get_publications_count(&self) -> u64 {
        self.publication_count
    }

    pub fn get_publications(
        &self,
        from_index: Option<U64>,
        limit: Option<u64>,
    ) -> Vec<Publication> {
        let start = from_index.unwrap_or(U64(0)).0.min(self.publication_count);
        let end = start
            .saturating_add(limit.unwrap_or(50).min(100))
            .min(self.publication_count);
        (start..end)
            .map(|position| {
                let publication_id = self
                    .publication_ids
                    .get(&position)
                    .expect("Publication index is inconsistent");
                self.publications
                    .get(&publication_id)
                    .expect("Indexed publication is missing")
            })
            .collect()
    }

    pub fn get_takedown(&self, publication_id: String) -> Option<TakedownRecord> {
        self.takedowns.get(&publication_id)
    }

    pub fn get_ticket(&self, ticket_id: String) -> Option<Ticket> {
        self.tickets.get(&ticket_id)
    }

    /// One recovery window at one block. Preserve positions, including misses.
    pub fn get_tickets(&self, ticket_ids: Vec<String>) -> Vec<Option<Ticket>> {
        require!(
            (1..=MAX_TICKET_READ_BATCH).contains(&ticket_ids.len()),
            "Expected 1 to 20 ticket IDs"
        );
        for id in &ticket_ids {
            assert_sha256("ticket_id", id);
        }
        ticket_ids
            .into_iter()
            .map(|id| self.get_ticket(id))
            .collect()
    }

    pub fn get_escrow_balance(&self) -> U128 {
        U128(self.escrow_balance)
    }

    pub fn get_tax_account_id(&self) -> AccountId {
        self.tax_account_id.clone()
    }

    pub fn get_vat_public_key(&self, key_version: u32) -> Option<String> {
        self.vat_keys
            .get(&key_version)
            .map(|key| format!("ed25519:{}", near_sdk::bs58::encode(key).into_string()))
    }

    /// Revoking a VAT key only narrows authority, so the admin or guardian may do it at once.
    /// Adding a key widens authority and is not available without a timelock.
    pub fn revoke_vat_key(&mut self, key_version: u32) {
        self.assert_admin_or_guardian();
        require!(
            self.vat_keys.remove(&key_version).is_some(),
            "Unknown VAT key version"
        );
        emit_governance_event(
            "vat_key_revoked",
            near_sdk::serde_json::json!({ "key_version": key_version }),
        );
    }

    pub fn get_tax_balance(&self) -> U128 {
        U128(self.tax_balance)
    }

    /// Bridge only, before the first playback token. Records the watch and moves no money: a
    /// crypto ticket becomes `watched_in_escrow` and its gross amount stays in escrow until
    /// `release_expired` or a refund; a card ticket becomes `watched`. Watched and released
    /// tickets are a no-op; refunded or voided tickets and taken-down publications fail.
    pub fn mark_watched(&mut self, ticket_id: String) -> bool {
        self.assert_bridge();
        let mut ticket = self
            .tickets
            .get(&ticket_id)
            .unwrap_or_else(|| env::panic_str("Ticket not found"));
        match ticket.status {
            TicketStatus::Watched | TicketStatus::WatchedInEscrow | TicketStatus::Released => {
                return false
            }
            TicketStatus::Refunded | TicketStatus::Voided => {
                env::panic_str("Ticket is not playable")
            }
            TicketStatus::Purchased => {}
        }
        let publication = self
            .publications
            .get(&ticket.publication_id)
            .expect("Publication not found");
        assert_profile(&publication.profile_id, &publication.profile_config_sha256);
        require!(
            publication.availability != PublicationAvailability::Takedown,
            "Publication is taken down"
        );
        ticket.status = match ticket.rail {
            TicketRail::Crypto => TicketStatus::WatchedInEscrow,
            TicketRail::Card => TicketStatus::Watched,
        };
        self.tickets.insert(&ticket_id, &ticket);
        let mut data = settled_event_data(&ticket, true);
        data["settled"] = near_sdk::serde_json::json!(false);
        emit_market_v2_event("ticket_watched", data);
        true
    }

    /// Refunds a crypto ticket's whole gross amount, watched or not, to the account the ticket
    /// key signed. youtick decides (technical failure only), so the payment operator submits;
    /// after a takedown anyone may submit. Allowed for 30 days after purchase, and indefinitely
    /// after a takedown. A failed transfer restores the ticket.
    pub fn refund_ticket(
        &mut self,
        ticket_id: String,
        refund_to: AccountId,
        expires_at_ms: String,
        signature: String,
    ) -> Promise {
        let mut ticket = self
            .tickets
            .get(&ticket_id)
            .unwrap_or_else(|| env::panic_str("Ticket not found"));
        let restore_status = ticket.status;
        require!(
            ticket.rail == TicketRail::Crypto
                && matches!(
                    restore_status,
                    TicketStatus::Purchased | TicketStatus::WatchedInEscrow
                ),
            "Only crypto tickets still in escrow can be refunded"
        );
        let now = env::block_timestamp_ms();
        let taken_down = self
            .publications
            .get(&ticket.publication_id)
            .is_some_and(|publication| {
                publication.availability == PublicationAvailability::Takedown
            });
        require!(
            taken_down || env::predecessor_account_id() == self.payment_operator_id,
            "Only the payment operator can refund before a takedown"
        );
        // Like card voids, the guardian's purchase pause stops operator refunds, so a compromised
        // operator cannot run old or declined buyer requests while its rotation timelock runs.
        // After a takedown the buyer's own refund stays open.
        require!(
            taken_down || !self.new_purchases_paused(),
            "New purchases are paused"
        );
        // The refund window is the escrow period; after a takedown it stays open indefinitely.
        require!(
            taken_down
                || now
                    < ticket
                        .purchased_at_ms
                        .0
                        .checked_add(ESCROW_RELEASE_MS)
                        .expect("Time overflow"),
            "Refund window has closed"
        );
        parse_signature_expiry_within(&expires_at_ms, now, MAX_REFUND_SIGNATURE_TTL_MS);
        let network = self.network_id();
        let contract_id = env::current_account_id();
        let message = signed_lines(&[
            TICKET_SIGNATURE_DOMAIN,
            &network,
            contract_id.as_str(),
            "refund_ticket",
            &ticket_id,
            &expires_at_ms,
            refund_to.as_str(),
        ]);
        verify_ed25519(
            &signature,
            &message,
            &parse_ed25519_key(&ticket.ticket_public_key),
            "Invalid ticket signature",
        );
        let amount = ticket.gross_usdc_micro.0;
        ticket.status = TicketStatus::Refunded;
        self.tickets.insert(&ticket_id, &ticket);
        self.escrow_balance = self
            .escrow_balance
            .checked_sub(amount)
            .expect("Escrow balance underflow");
        self.ft_transfer(refund_to.clone(), amount, "ticket refund")
            .then(
                Promise::new(env::current_account_id()).function_call(
                    "on_ticket_refund".to_string(),
                    near_sdk::serde_json::to_vec(&TicketRefundCallbackArgs {
                        ticket_id,
                        receiver_id: refund_to,
                        amount: U128(amount),
                        restore_status: Some(restore_status),
                    })
                    .expect("Failed to serialize callback"),
                    NearToken::from_yoctonear(0),
                    TICKET_CALLBACK_GAS,
                ),
            )
    }

    /// Anyone may release crypto tickets still in escrow (watched or not) 30 days after purchase.
    /// VAT and the platform share move to their balances and the creator share is credited to
    /// the creator balance (no push, so batches stay within gas and log limits). Ineligible IDs
    /// are skipped. Returns how many tickets were released.
    pub fn release_expired(&mut self, ticket_ids: Vec<String>) -> u32 {
        require!(
            !ticket_ids.is_empty() && ticket_ids.len() <= MAX_RELEASE_BATCH,
            "Release 1-25 tickets per call"
        );
        let now = env::block_timestamp_ms();
        let mut released = 0;
        for ticket_id in ticket_ids {
            let Some(mut ticket) = self.tickets.get(&ticket_id) else {
                continue;
            };
            let due = ticket
                .purchased_at_ms
                .0
                .checked_add(ESCROW_RELEASE_MS)
                .expect("Time overflow");
            let taken_down =
                self.publications
                    .get(&ticket.publication_id)
                    .is_some_and(|publication| {
                        publication.availability == PublicationAvailability::Takedown
                    });
            if !matches!(
                ticket.status,
                TicketStatus::Purchased | TicketStatus::WatchedInEscrow
            ) || ticket.rail != TicketRail::Crypto
                || now < due
                || taken_down
            {
                continue;
            }
            ticket.status = TicketStatus::Released;
            self.tickets.insert(&ticket_id, &ticket);
            self.settle_ticket(&ticket);
            emit_market_v2_event("ticket_released", settled_event_data(&ticket, false));
            released += 1;
        }
        if released > 0 {
            self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        }
        released
    }

    /// Adds or renews a ticket device. The ticket key signs; anyone (normally the relayer)
    /// submits, so the viewer needs no NEAR transaction. At most three devices are active; a
    /// fourth requires a prior removal. A signature for an older device epoch is rejected.
    pub fn add_device(
        &mut self,
        ticket_id: String,
        session_public_key: String,
        certificate_sha256: String,
        device_epoch: String,
        expires_at_ms: String,
        signature: String,
    ) -> TicketDevice {
        let mut ticket = self.playable_ticket(&ticket_id);
        parse_ed25519_key(&session_public_key);
        assert_sha256("certificate_sha256", &certificate_sha256);
        self.verify_ticket_action(
            &ticket,
            "add_device",
            &expires_at_ms,
            &[&session_public_key, &certificate_sha256, &device_epoch],
            &signature,
        );
        require!(
            parse_canonical_decimal("device_epoch", &device_epoch, u32::MAX as u128) as u32
                == ticket.device_epoch,
            "Stale device epoch"
        );
        let now = env::block_timestamp_ms();
        ticket.devices.retain(|device| {
            device.expires_at_ms.0 > now && device.session_public_key != session_public_key
        });
        // A concurrent link can fill the last slot after the viewer checks the list.
        require!(
            ticket.devices.len() < MAX_TICKET_DEVICES,
            "Device limit reached"
        );
        let device = TicketDevice {
            session_public_key,
            certificate_sha256,
            authorized_at_ms: U64(now),
            expires_at_ms: U64(now
                .checked_add(PLAYBACK_DEVICE_LIFETIME_MS)
                .expect("Time overflow")),
        };
        ticket.devices.push(device.clone());
        self.tickets.insert(&ticket_id, &ticket);
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        emit_market_v2_event(
            "device_added",
            near_sdk::serde_json::json!({
                "ticket_id": ticket_id,
                "session_public_key": device.session_public_key,
                "device_epoch": ticket.device_epoch.to_string(),
                "expires_at_ms": device.expires_at_ms.0.to_string(),
            }),
        );
        device
    }

    /// The ticket holder removes a device. Every revocation advances the device epoch, so no
    /// outstanding add_device signature can bring the device back.
    pub fn revoke_device(
        &mut self,
        ticket_id: String,
        session_public_key: String,
        device_epoch: String,
        expires_at_ms: String,
        signature: String,
    ) {
        let ticket = self
            .tickets
            .get(&ticket_id)
            .unwrap_or_else(|| env::panic_str("Ticket not found"));
        parse_ed25519_key(&session_public_key);
        self.verify_ticket_action(
            &ticket,
            "revoke_device",
            &expires_at_ms,
            &[&session_public_key, &device_epoch],
            &signature,
        );
        require!(
            parse_canonical_decimal("device_epoch", &device_epoch, u32::MAX as u128) as u32
                == ticket.device_epoch,
            "Stale device epoch"
        );
        self.revoke_ticket_device(ticket, session_public_key);
    }

    /// The platform removes a leaked device (for example, traced by its watermark).
    pub fn platform_revoke_device(&mut self, ticket_id: String, session_public_key: String) {
        require!(
            env::predecessor_account_id() == self.platform_account_id,
            "Only the platform account can revoke devices"
        );
        let ticket = self
            .tickets
            .get(&ticket_id)
            .unwrap_or_else(|| env::panic_str("Ticket not found"));
        parse_ed25519_key(&session_public_key);
        self.revoke_ticket_device(ticket, session_public_key);
    }

    pub fn get_payment_operator_id(&self) -> AccountId {
        self.payment_operator_id.clone()
    }

    /// Payment operator only, after a verified provider purchase event. Writes a card ticket
    /// without moving tokens. The ticket key's `card_purchase` signature binds the device, the
    /// payment reference and the charged amount; each payment reference creates one ticket.
    /// The call takes no deposit, so the operator can sign it with a function-call access key:
    /// the ticket's storage is paid from the contract's reserve headroom (the NEAR above the
    /// storage stake and `near_operational_reserve`, see `get_storage_reserve_status`). When the
    /// headroom does not cover it the call fails and the payment service keeps the order waiting,
    /// so a compromised operator can at most spend the headroom, never the reserve itself.
    pub fn issue_card_ticket(
        &mut self,
        ticket_public_key: String,
        publication_id: String,
        device: SignedTicketDevice,
        payment_reference_hmac: String,
        gross_minor: String,
        currency: String,
    ) -> Ticket {
        require!(
            env::predecessor_account_id() == self.payment_operator_id,
            "Only the payment operator can issue card tickets"
        );
        require!(
            env::attached_deposit().is_zero(),
            "issue_card_ticket takes no deposit"
        );
        require!(!self.new_purchases_paused(), "New purchases are paused");
        require!(
            self.public_testnet_beta_state().is_none()
                || self.active_public_testnet_beta().is_some(),
            "Public beta is not active"
        );
        assert_identifier("publication_id", &publication_id);
        let ticket_key = parse_ed25519_key(&ticket_public_key);
        let ticket_id = hex_sha256(&ticket_key);
        parse_ed25519_key(&device.session_public_key);
        assert_sha256("certificate_sha256", &device.certificate_sha256);
        assert_sha256("payment_reference_hmac", &payment_reference_hmac);
        require!(
            parse_canonical_decimal("gross_minor", &gross_minor, u64::MAX as u128) > 0,
            "gross_minor must be positive"
        );
        require!(
            currency.len() == 3 && currency.bytes().all(|byte| byte.is_ascii_uppercase()),
            "currency must be an ISO 4217 code"
        );
        let now = env::block_timestamp_ms();
        parse_signature_expiry(&device.expires_at_ms, now);
        let publication = self
            .publications
            .get(&publication_id)
            .expect("Publication not found");
        assert_profile(&publication.profile_id, &publication.profile_config_sha256);
        require!(
            publication.availability == PublicationAvailability::Active,
            "Publication is not on sale"
        );
        require!(
            self.tickets.get(&ticket_id).is_none(),
            "Ticket already exists"
        );
        require!(
            !self.card_references.contains(&payment_reference_hmac),
            "Payment reference already used"
        );
        let network = self.network_id();
        let contract_id = env::current_account_id();
        let message = signed_lines(&[
            TICKET_SIGNATURE_DOMAIN,
            &network,
            contract_id.as_str(),
            "card_purchase",
            &ticket_id,
            &device.expires_at_ms,
            &publication_id,
            &device.session_public_key,
            &device.certificate_sha256,
            &payment_reference_hmac,
            &gross_minor,
            &currency,
        ]);
        verify_ed25519(
            &device.signature,
            &message,
            &ticket_key,
            "Invalid ticket signature",
        );

        // Measured before the writes: afterwards the headroom already reflects the new bytes.
        let reserve_headroom = self.storage_reserve_status().reserve_headroom_yocto.0;
        let storage_before = env::storage_usage();
        let ticket = Ticket {
            ticket_id: ticket_id.clone(),
            ticket_public_key,
            publication_id: publication_id.clone(),
            creator_id: publication.creator_id.clone(),
            rail: TicketRail::Card,
            status: TicketStatus::Purchased,
            gross_usdc_micro: U128(0),
            vat_usdc_micro: U128(0),
            platform_usdc_micro: U128(0),
            creator_usdc_micro: U128(0),
            vat_key_version: 0,
            purchased_at_ms: U64(now),
            device_epoch: 0,
            devices: vec![TicketDevice {
                session_public_key: device.session_public_key,
                certificate_sha256: device.certificate_sha256,
                authorized_at_ms: U64(now),
                expires_at_ms: U64(now
                    .checked_add(PLAYBACK_DEVICE_LIFETIME_MS)
                    .expect("Time overflow")),
            }],
            card: Some(CardTicketData {
                payment_reference_hmac: payment_reference_hmac.clone(),
                gross_minor: U64(gross_minor.parse().expect("checked above")),
                currency: currency.clone(),
            }),
        };
        self.tickets.insert(&ticket_id, &ticket);
        self.card_references.insert(&payment_reference_hmac);
        let storage_cost = env::storage_byte_cost()
            .saturating_mul(u128::from(
                env::storage_usage().saturating_sub(storage_before),
            ))
            .as_yoctonear();
        if storage_cost > reserve_headroom {
            // On chain the panic reverts the writes; the unit-test host keeps them, so undo
            // them first and leave no partial ticket or used reference behind.
            self.tickets.remove(&ticket_id);
            self.card_references.remove(&payment_reference_hmac);
            env::panic_str(&format!(
                "Card ticket storage exceeds the operational reserve headroom ({storage_cost} > {reserve_headroom} yoctoNEAR)"
            ));
        }
        emit_market_v2_event(
            "card_ticket_issued",
            near_sdk::serde_json::json!({
                "ticket_id": ticket_id,
                "publication_id": publication_id,
                "creator_id": publication.creator_id,
                "rail": "card",
                "gross_minor": gross_minor,
                "currency": currency,
                "payment_reference_hmac": payment_reference_hmac,
                "status": "purchased",
            }),
        );
        ticket
    }

    /// Payment operator only, after a provider refund or a lost chargeback. The card ticket
    /// becomes `voided` and loses its devices; the record and its payment reference remain.
    pub fn void_card_ticket(&mut self, ticket_id: String, reason: String) {
        require!(
            env::predecessor_account_id() == self.payment_operator_id,
            "Only the payment operator can void card tickets"
        );
        // The guardian's purchase pause also stops voids, so a compromised operator cannot
        // revoke paid tickets while its rotation timelock runs.
        require!(!self.new_purchases_paused(), "New purchases are paused");
        require!(
            reason == "refund" || reason == "chargeback",
            "reason must be refund or chargeback"
        );
        let mut ticket = self
            .tickets
            .get(&ticket_id)
            .unwrap_or_else(|| env::panic_str("Ticket not found"));
        require!(
            ticket.rail == TicketRail::Card,
            "Only card tickets can be voided"
        );
        require!(
            matches!(
                ticket.status,
                TicketStatus::Purchased | TicketStatus::Watched
            ),
            "Ticket is already voided"
        );
        ticket.status = TicketStatus::Voided;
        ticket.devices.clear();
        self.tickets.insert(&ticket_id, &ticket);
        emit_market_v2_event(
            "card_ticket_voided",
            near_sdk::serde_json::json!({
                "ticket_id": ticket_id,
                "publication_id": ticket.publication_id,
                "reason": reason,
            }),
        );
    }

    pub fn withdraw_tax_balance(&mut self) -> Promise {
        let caller = env::predecessor_account_id();
        require!(
            caller == self.tax_account_id || caller == self.platform_account_id,
            "Only the tax or platform account can withdraw VAT"
        );
        let amount = self.tax_balance;
        require!(amount > 0, "No tax balance");
        self.tax_balance = 0;
        self.ft_transfer(self.tax_account_id.clone(), amount, "VAT")
            .then(
                Promise::new(env::current_account_id()).function_call(
                    "on_tax_withdraw".to_string(),
                    near_sdk::serde_json::to_vec(&PlatformWithdrawCallbackArgs {
                        amount: U128(amount),
                    })
                    .expect("Failed to serialize callback"),
                    NearToken::from_yoctonear(0),
                    WITHDRAW_CALLBACK_GAS,
                ),
            )
    }

    #[private]
    pub fn on_tax_withdraw(&mut self, amount: U128) -> bool {
        require!(
            env::promise_results_count() == 1,
            "Expected one withdrawal result"
        );
        if near_sdk::is_promise_success() {
            return true;
        }
        self.tax_balance = self
            .tax_balance
            .checked_add(amount.0)
            .expect("Tax balance overflow");
        false
    }

    /// A completed refund clears the ticket's devices; a failed one restores the ticket to the
    /// status it had before the refund. `restore_status` is absent only in a callback scheduled
    /// by the earlier `refund_unwatched`, which refunded `purchased` tickets alone.
    #[private]
    pub fn on_ticket_refund(
        &mut self,
        ticket_id: String,
        receiver_id: AccountId,
        amount: U128,
        restore_status: Option<TicketStatus>,
    ) -> bool {
        require!(
            env::promise_results_count() == 1,
            "Expected one refund result"
        );
        let _ = receiver_id;
        let mut ticket = self.tickets.get(&ticket_id).expect("Ticket not found");
        if near_sdk::is_promise_success() {
            ticket.devices.clear();
            self.tickets.insert(&ticket_id, &ticket);
            emit_market_v2_event(
                "ticket_refunded",
                near_sdk::serde_json::json!({
                    "ticket_id": ticket_id,
                    "publication_id": ticket.publication_id,
                    "rail": "crypto",
                    "refunded_usdc_micro": amount.0.to_string(),
                }),
            );
            return true;
        }
        ticket.status = restore_status.unwrap_or(TicketStatus::Purchased);
        self.tickets.insert(&ticket_id, &ticket);
        self.escrow_balance = self
            .escrow_balance
            .checked_add(amount.0)
            .expect("Escrow balance overflow");
        false
    }

    pub fn get_creator_balance(&self, creator_id: AccountId) -> U128 {
        U128(self.creator_balances.get(&creator_id).unwrap_or(0))
    }

    pub fn get_platform_balance(&self) -> U128 {
        U128(self.platform_balance)
    }

    pub fn get_platform_near_balance(&self) -> U128 {
        U128(self.platform_near_balance)
    }

    pub fn get_quote_key_version(&self) -> u32 {
        self.quote_key_version
    }

    pub fn get_storage_reserve_status(&self) -> StorageReserveStatus {
        self.storage_reserve_status()
    }

    pub fn get_public_testnet_beta_state(&self) -> Option<PublicTestnetBetaState> {
        self.public_testnet_beta_state()
    }

    pub fn get_public_testnet_beta_job(&self, job_id: String) -> Option<PublicTestnetBetaJob> {
        read_raw(&public_testnet_beta_job_key(&job_id))
    }

    pub fn has_public_testnet_beta_job_today(&self, creator_id: AccountId) -> bool {
        let day = env::block_timestamp_ms() / (24 * 60 * 60 * 1_000);
        env::storage_has_key(&public_testnet_beta_day_key(&creator_id, day))
    }

    pub fn get_governance_state(&self) -> GovernanceState {
        GovernanceState {
            state_version: self.state_version,
            admin_account_id: self.admin_account_id.clone(),
            guardian_account_id: self.guardian_account_id.clone(),
            active_bridge_account_id: self.active_bridge_account_id.clone(),
            pending_bridge_account_id: self.pending_bridge_account_id.clone(),
            bridge_frozen: self.bridge_frozen,
            new_purchases_paused: self.new_purchases_paused(),
            bridge_rotation_proposed_at_ms: self.bridge_rotation_proposed_at_ms.map(U64),
        }
    }

    pub fn get_usdc_contract_id(&self) -> AccountId {
        self.usdc_contract_id()
    }
}

impl Contract {
    fn public_testnet_beta_state(&self) -> Option<PublicTestnetBetaState> {
        read_raw(PUBLIC_TESTNET_BETA_STATE_KEY)
    }

    fn active_public_testnet_beta(&self) -> Option<PublicTestnetBetaState> {
        let state = self.public_testnet_beta_state()?;
        (state.closed_at_ms.is_none() && env::block_timestamp_ms() < state.ends_at_ms.0)
            .then_some(state)
    }

    fn enroll_studio_authority(
        &mut self,
        mode: StudioRecovery,
        creator_public_key: String,
        recovery_public_key: String,
        expires_at_ms: U64,
        signature: String,
        recovery_signature: String,
    ) {
        let (creator_id, current) = studio_identity(&creator_public_key);
        require!(
            self.can_enroll_studio_recovery(creator_id.clone()),
            "Studio recovery enrollment unavailable"
        );
        let (recovery_id, recovery) = self.unused_studio_key(&recovery_public_key);
        let expiry = expires_at_ms.0.to_string();
        parse_signature_expiry_within(&expiry, env::block_timestamp_ms(), STUDIO_BIND_TTL_MS);
        let message = signed_lines(&[
            STUDIO_DOMAIN,
            &self.network_id(),
            env::current_account_id().as_str(),
            match mode {
                StudioRecovery::Passkey => "enroll_studio_recovery",
                StudioRecovery::Google => "enroll_google_studio",
            },
            creator_id.as_str(),
            &creator_public_key,
            &recovery_public_key,
            &expiry,
        ]);
        verify_ed25519(&signature, &message, &current, "Invalid Studio approval");
        verify_ed25519(
            &recovery_signature,
            &message,
            &recovery,
            "Invalid recovery approval",
        );
        let authority = StudioAuthority {
            creator_public_key,
            recovery_public_key,
            epoch: 0,
        };
        write_raw(&studio_signer_key(&recovery_id), &creator_id);
        write_raw(&studio_authority_key(&creator_id), &authority);
        if matches!(mode, StudioRecovery::Google) {
            env::storage_write(&studio_google_key(&creator_id), &[1]);
        }
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        emit_market_event(
            "studio_recovery_enrolled",
            &format!("studio-recovery:{creator_id}"),
            near_sdk::serde_json::json!({"account_id": creator_id, "epoch": 0}),
        );
    }

    fn unused_studio_key(&self, public_key: &str) -> (AccountId, [u8; 32]) {
        require!(
            self.is_studio_key_available(public_key.to_string()),
            "Studio key unavailable"
        );
        (studio_key_id(public_key), parse_ed25519_key(public_key))
    }

    fn assert_runway(&self, minimum_bytes: u128) {
        require!(
            self.storage_reserve_status().reserve_runway_bytes.0 >= minimum_bytes,
            format!("Storage runway must remain at least {minimum_bytes} bytes")
        );
    }

    fn public_testnet_beta_job(&self, job_id: &str) -> Option<PublicTestnetBetaJob> {
        read_raw(&public_testnet_beta_job_key(job_id))
    }

    fn admit_public_testnet_beta_job(
        &self,
        request: &PaidJobRequest,
        quote: &SponsoredUploadQuote,
    ) -> PublicTestnetBetaJob {
        let mut state = self
            .active_public_testnet_beta()
            .expect("Public beta is not active");
        let now_ms = env::block_timestamp_ms();
        require!(
            now_ms < state.upload_closes_at_ms.0,
            "Public beta upload admission is closed"
        );
        require!(
            request.expected_source_bytes.0 <= PUBLIC_TESTNET_BETA_MAX_SOURCE_BYTES,
            "Public beta source exceeds 1,000,000,000 bytes"
        );
        require!(
            state.total_job_count < PUBLIC_TESTNET_BETA_MAX_JOBS,
            "Public beta job limit reached"
        );
        let day = now_ms / (24 * 60 * 60 * 1_000);
        let day_key = public_testnet_beta_day_key(&request.creator_id, day);
        require!(
            !env::storage_has_key(&day_key),
            "Creator already has a public beta job today"
        );
        let job_key = public_testnet_beta_job_key(&request.job_id);
        require!(
            !env::storage_has_key(&job_key),
            "Public beta job already exists"
        );
        let deadline_at_ms = now_ms
            .checked_add(PUBLIC_TESTNET_BETA_JOB_TTL_MS)
            .expect("Public beta job deadline overflow")
            .min(state.ends_at_ms.0);
        require!(
            request.upload_key_expires_at_ms.0 <= deadline_at_ms,
            "Upload key exceeds public beta job deadline"
        );
        let marker = PublicTestnetBetaJob {
            creator_id: request.creator_id.clone(),
            generation: 1,
            request_sha256: paid_job_request_sha256(request),
            sponsor_quote_id: quote.quote_id.clone(),
            admitted_at_ms: U64(now_ms),
            deadline_at_ms: U64(deadline_at_ms),
        };
        state.total_job_count = state
            .total_job_count
            .checked_add(1)
            .expect("Public beta job count overflow");
        write_raw(&job_key, &marker);
        env::storage_write(&day_key, request.job_id.as_bytes());
        write_raw(PUBLIC_TESTNET_BETA_STATE_KEY, &state);
        marker
    }

    fn require_public_testnet_beta_job(&self, job: &MediaJob) -> PublicTestnetBetaJob {
        let marker = self
            .public_testnet_beta_job(&job.job_id)
            .expect("Public beta job marker not found");
        require!(
            marker.creator_id == job.creator_id,
            "Public beta creator mismatch"
        );
        require!(
            marker.generation == job.generation,
            "Public beta generation mismatch"
        );
        require!(
            job.fee_quote_hash.as_deref() == Some(marker.sponsor_quote_id.as_str()),
            "Public beta sponsor quote mismatch"
        );
        marker
    }

    fn new_purchases_paused(&self) -> bool {
        env::storage_read(NEW_PURCHASES_PAUSED_KEY).as_deref() == Some(&[1])
    }

    fn storage_reserve_status(&self) -> StorageReserveStatus {
        let storage_usage = env::storage_usage();
        let storage_byte_cost = env::storage_byte_cost().as_yoctonear();
        let storage_stake = u128::from(storage_usage)
            .checked_mul(storage_byte_cost)
            .expect("Storage stake overflow");
        let protected = storage_stake
            .checked_add(self.near_operational_reserve)
            .expect("Protected NEAR balance overflow");
        let account_balance = env::account_balance().as_yoctonear();
        let reserve_headroom = account_balance.saturating_sub(protected);
        StorageReserveStatus {
            storage_usage_bytes: U64(storage_usage),
            storage_byte_cost_yocto: U128(storage_byte_cost),
            storage_stake_yocto: U128(storage_stake),
            operational_reserve_yocto: U128(self.near_operational_reserve),
            account_balance_yocto: U128(account_balance),
            reserve_headroom_yocto: U128(reserve_headroom),
            reserve_runway_bytes: U128(reserve_headroom / storage_byte_cost),
            reserve_covered: account_balance >= protected,
        }
    }

    fn verify_creator_fee_quote(
        &self,
        request: &PaidJobRequest,
        quote: &CreatorFeeQuote,
        signature: &[u8],
    ) {
        let now = env::block_timestamp_ms();
        require!(
            quote.domain == "youtick.creator-fee-quote",
            "Invalid quote domain"
        );
        require!(quote.version == "1", "Invalid quote version");
        require!(quote.network == self.network_id(), "Quote network mismatch");
        require!(
            quote.contract_id == env::current_account_id(),
            "Quote contract mismatch"
        );
        require!(
            quote.creator_id == request.creator_id && quote.job_id == request.job_id,
            "Quote job mismatch"
        );
        require!(
            quote.expected_source_bytes == request.expected_source_bytes,
            "Quote byte count mismatch"
        );
        require!(
            quote.quote_key_version == self.quote_key_version,
            "Quote key version mismatch"
        );
        require!(
            quote.rate_timestamp_ms.0 <= now
                && now - quote.rate_timestamp_ms.0 <= QUOTE_MAX_SOURCE_AGE_MS,
            "Stale quote rate"
        );
        require!(
            quote.expires_at_ms.0 > now
                && quote.expires_at_ms.0 - quote.rate_timestamp_ms.0 <= QUOTE_MAX_LIFETIME_MS,
            "Expired quote"
        );
        require!(
            !quote.rate_source.is_empty()
                && !quote.rate_source.contains('\r')
                && !quote.rate_source.contains('\n'),
            "Invalid rate source"
        );
        let fee_usd_micro = upload_fee_usdc(request.expected_source_bytes.0);
        require!(
            quote.fee_usd_micro.0 == fee_usd_micro,
            "Quote USD fee mismatch"
        );
        require!(quote.near_usd_micro.0 > 0, "Invalid NEAR/USD rate");
        let fee_near_yocto = fee_usd_micro
            .checked_mul(10u128.pow(24))
            .expect("NEAR fee overflow")
            .div_ceil(quote.near_usd_micro.0);
        require!(
            quote.fee_near_yocto.0 == fee_near_yocto,
            "Quote NEAR fee mismatch"
        );
        let message = canonical_quote_message(quote);
        self.verify_quote_signature(&message, &quote.quote_id, signature);
    }

    fn verify_sponsored_upload_quote(
        &self,
        request: &PaidJobRequest,
        quote: &SponsoredUploadQuote,
        signature: &[u8],
    ) {
        assert_paid_job_request(request);
        let now_ms = env::block_timestamp_ms();
        let block_height = env::block_height();
        require!(
            quote.domain == "youtick.sponsored-upload-quote",
            "Invalid quote domain"
        );
        require!(quote.version == "1", "Invalid quote version");
        require!(quote.network == self.network_id(), "Quote network mismatch");
        require!(
            quote.contract_id == env::current_account_id(),
            "Quote contract mismatch"
        );
        require!(
            quote.creator_id == request.creator_id && quote.job_id == request.job_id,
            "Quote job mismatch"
        );
        require!(
            quote.request_sha256 == paid_job_request_sha256(request),
            "Quote request mismatch"
        );
        require!(
            quote.expected_source_bytes == request.expected_source_bytes,
            "Quote byte count mismatch"
        );
        require!(
            quote.delegate_receiver_id == self.usdc_contract_id()
                && quote.delegate_method == "ft_transfer_call"
                && quote.delegate_gas.0 == SPONSORED_UPLOAD_DELEGATE_GAS
                && quote.delegate_deposit_yocto.0 == SPONSORED_UPLOAD_DEPOSIT_YOCTO,
            "Invalid sponsored delegate policy"
        );
        require!(
            quote.quote_block_height.0 <= block_height
                && block_height <= quote.max_delegate_block_height.0
                && quote.quote_block_height.0 < quote.max_delegate_block_height.0
                && quote
                    .max_delegate_block_height
                    .0
                    .checked_sub(quote.quote_block_height.0)
                    .is_some_and(|window| window <= SPONSORED_UPLOAD_MAX_BLOCK_WINDOW),
            "Expired delegate block window"
        );
        require!(
            quote.issued_at_ms.0 <= now_ms
                && now_ms - quote.issued_at_ms.0 <= QUOTE_MAX_LIFETIME_MS,
            "Stale sponsored quote"
        );
        require!(
            quote.expires_at_ms.0 > now_ms
                && quote.expires_at_ms.0 > quote.issued_at_ms.0
                && quote.expires_at_ms.0 - quote.issued_at_ms.0 <= QUOTE_MAX_LIFETIME_MS,
            "Expired quote"
        );
        require!(
            quote.quote_key_version == self.quote_key_version,
            "Quote key version mismatch"
        );
        let upload_fee_usdc = upload_fee_usdc(request.expected_source_bytes.0);
        require!(
            quote.upload_fee_usdc.0 == upload_fee_usdc,
            "Quote upload fee mismatch"
        );
        require!(
            quote.sponsor_fee_usdc.0 == SPONSORED_UPLOAD_FEE_USDC,
            "Quote sponsor fee mismatch"
        );
        let total_fee_usdc = upload_fee_usdc
            .checked_add(SPONSORED_UPLOAD_FEE_USDC)
            .expect("Sponsored total fee overflow");
        require!(
            quote.total_fee_usdc.0 == total_fee_usdc,
            "Quote total fee mismatch"
        );
        let message = canonical_sponsored_upload_quote_message(quote);
        self.verify_quote_signature(&message, &quote.quote_id, signature);
    }

    fn verify_quote_signature(&self, message: &str, quote_id: &str, signature: &[u8]) {
        require!(
            quote_id == hex_sha256(message.as_bytes()),
            "Quote ID mismatch"
        );
        let signature: [u8; 64] = signature
            .try_into()
            .unwrap_or_else(|_| env::panic_str("Invalid quote signature"));
        let public_key: [u8; 32] = self
            .quote_public_key
            .as_slice()
            .try_into()
            .expect("Invalid quote public key");
        require!(
            env::ed25519_verify(&signature, message.as_bytes(), &public_key),
            "Invalid quote signature"
        );
    }

    fn network_id(&self) -> String {
        if env::current_account_id().as_str().ends_with(".testnet") {
            "testnet".to_string()
        } else if env::current_account_id().as_str().ends_with(".near") {
            "mainnet".to_string()
        } else {
            env::panic_str("Unsupported NEAR network")
        }
    }
    fn assert_bridge(&self) {
        require!(
            env::predecessor_account_id() == self.active_bridge_account_id,
            "Only the configured bridge can call this method"
        );
        require!(!self.bridge_frozen, "Bridge is frozen");
    }

    fn assert_admin(&self) {
        require!(
            env::predecessor_account_id() == self.admin_account_id,
            "Only the admin account can call this method"
        );
    }

    fn assert_guardian(&self) {
        require!(
            env::predecessor_account_id() == self.guardian_account_id,
            "Only the guardian account can call this method"
        );
    }

    fn assert_admin_or_guardian(&self) {
        let predecessor = env::predecessor_account_id();
        require!(
            predecessor == self.admin_account_id || predecessor == self.guardian_account_id,
            "Only the admin or guardian account can call this method"
        );
    }

    fn assert_valid_bridge_account(&self, account_id: &AccountId) {
        require!(
            account_id != &self.active_bridge_account_id
                && account_id != &self.platform_account_id
                && account_id != &self.takedown_authority_id
                && account_id != &self.admin_account_id
                && account_id != &self.guardian_account_id
                && account_id != &self.payment_operator_id,
            "Bridge account must be a separate authority"
        );
    }

    fn role_account_id(&self, role: GovernanceRole) -> &AccountId {
        match role {
            GovernanceRole::Admin => &self.admin_account_id,
            GovernanceRole::Guardian => &self.guardian_account_id,
            GovernanceRole::Platform => &self.platform_account_id,
            GovernanceRole::TakedownAuthority => &self.takedown_authority_id,
            GovernanceRole::PaymentOperator => &self.payment_operator_id,
        }
    }

    fn governance_delay_ms(&self, mainnet_delay_ms: u64) -> u64 {
        if self.network_id() == "testnet" {
            0
        } else {
            mainnet_delay_ms
        }
    }

    fn role_rotation_delay_ms(&self) -> u64 {
        self.governance_delay_ms(MAINNET_ROLE_ROTATION_DELAY_MS)
    }

    fn bridge_rotation_executable_at_ms(&self, proposed_at_ms: u64) -> u64 {
        proposed_at_ms
            .checked_add(self.governance_delay_ms(MAINNET_BRIDGE_ROTATION_DELAY_MS))
            .expect("Bridge rotation delay overflow")
    }

    fn reopen_executable_at_ms(&self, requested_at_ms: u64) -> u64 {
        requested_at_ms
            .checked_add(self.governance_delay_ms(MAINNET_REOPEN_DELAY_MS))
            .expect("Reopen delay overflow")
    }

    fn assert_reopen_elapsed(&self, request_key: &[u8]) {
        let requested_at_ms = read_raw::<u64>(request_key).expect("Reopen has not been requested");
        require!(
            env::block_timestamp_ms() >= self.reopen_executable_at_ms(requested_at_ms),
            "Reopen timelock has not elapsed"
        );
    }

    // Applies the same separation rules as `new` to the post-rotation roles.
    fn assert_valid_role_assignment(&self, role: GovernanceRole, next_account_id: &AccountId) {
        require!(
            next_account_id != self.role_account_id(role),
            "Role already uses this account"
        );
        let pick = |candidate: GovernanceRole| {
            if candidate == role {
                next_account_id
            } else {
                self.role_account_id(candidate)
            }
        };
        let admin = pick(GovernanceRole::Admin);
        let guardian = pick(GovernanceRole::Guardian);
        let platform = pick(GovernanceRole::Platform);
        let takedown = pick(GovernanceRole::TakedownAuthority);
        let operator = pick(GovernanceRole::PaymentOperator);
        let bridge = &self.active_bridge_account_id;
        require!(
            operator != bridge
                && operator != platform
                && operator != admin
                && operator != guardian
                && operator != takedown
                && operator != &self.tax_account_id,
            "Payment operator must be a separate authority"
        );
        require!(
            platform != bridge,
            "Platform and bridge accounts must differ"
        );
        require!(admin != guardian, "Admin and guardian accounts must differ");
        require!(
            admin != bridge && guardian != bridge,
            "Admin, guardian and bridge accounts must differ"
        );
        require!(
            takedown != bridge && takedown != platform,
            "Takedown authority must be separate"
        );
        if let Some(pending_bridge) = &self.pending_bridge_account_id {
            require!(
                next_account_id != pending_bridge,
                "Role account must differ from the pending bridge"
            );
        }
    }

    fn assert_takedown_authority(&self) {
        require!(
            env::predecessor_account_id() == self.takedown_authority_id,
            "Only the configured takedown authority can call this method"
        );
    }

    fn job_for_generation(&self, job_id: &str, generation: u64) -> MediaJob {
        let job = self
            .media_jobs
            .get(&job_id.to_string())
            .expect("Media job not found");
        require!(
            job.generation == generation,
            "Media job generation mismatch"
        );
        job
    }

    fn bind_identity(
        &self,
        bindings: &LookupMap<String, String>,
        identity: &str,
        job_id: &str,
        label: &str,
    ) {
        if let Some(existing) = bindings.get(&identity.to_string()) {
            require!(existing == job_id, format!("{label} is already bound"));
        }
    }

    fn usdc_contract_id(&self) -> AccountId {
        let current = env::current_account_id();
        let value = if current.as_str().ends_with(".testnet") {
            TESTNET_USDC
        } else if current.as_str().ends_with(".near") {
            MAINNET_USDC
        } else {
            env::panic_str("Unsupported NEAR network");
        };
        value.parse().expect("Invalid embedded USDC account")
    }

    fn ft_transfer(&self, receiver_id: AccountId, amount: u128, memo: &str) -> Promise {
        Promise::new(self.usdc_contract_id()).function_call(
            "ft_transfer".to_string(),
            near_sdk::serde_json::to_vec(&FtTransferArgs {
                receiver_id,
                amount: U128(amount),
                memo: Some(memo.to_string()),
            })
            .expect("Failed to serialize ft_transfer"),
            NearToken::from_yoctonear(1),
            FT_TRANSFER_GAS,
        )
    }
}

fn publication_matches(publication: &Publication, submission: &PublicationSubmission) -> bool {
    publication.generation == submission.generation
        && publication.creator_id == submission.creator_id
        && publication.expected_source_bytes == submission.expected_source_bytes
        && publication.profile_id == submission.profile_id
        && publication.profile_config_sha256 == submission.profile_config_sha256
        && publication.asset_id_hash == submission.asset_id_hash
        && publication.playback_id == submission.playback_id
        && publication.project_id_hash == submission.project_id_hash
        && publication.verified_source_bytes == submission.verified_source_bytes
        && publication.provider_source_fingerprint == submission.provider_source_fingerprint
        && publication.ready_at_ms == submission.ready_at_ms
        && publication.published_availability == submission.availability
}

// --- Market v2 tickets (protocol/youtick-market-v2) ------------------------------------------

#[derive(Deserialize)]
#[serde(crate = "near_sdk::serde")]
struct ActionProbe {
    action: Option<String>,
}

fn transfer_action(msg: &str) -> Option<String> {
    near_sdk::serde_json::from_str::<ActionProbe>(msg)
        .ok()
        .and_then(|probe| probe.action)
}

#[derive(Debug, PartialEq, Eq)]
struct TicketSplit {
    vat: u128,
    platform: u128,
    creator: u128,
}

/// VAT is attested by youtick; the contract only bounds it. `vat + platform + creator == gross`.
fn split_ticket_amount(gross: u128, vat: u128) -> TicketSplit {
    require!(
        gross >= MIN_TICKET_PRICE_USDC,
        "Ticket price is below the 5 USDC minimum"
    );
    require!(
        vat.checked_mul(10_000 + MAX_VAT_RATE_BPS)
            .expect("VAT overflow")
            <= gross.checked_mul(MAX_VAT_RATE_BPS).expect("Gross overflow"),
        "VAT exceeds the maximum inclusive rate"
    );
    let net = gross - vat;
    let platform = net / PLATFORM_DIVISOR;
    TicketSplit {
        vat,
        platform,
        creator: net - platform,
    }
}

/// Parses `ed25519:<base58>` and requires the canonical encoding of exactly 32 bytes, so the
/// raw string can be used in signed messages.
fn parse_ed25519_key(value: &str) -> [u8; 32] {
    let encoded = value
        .strip_prefix("ed25519:")
        .unwrap_or_else(|| env::panic_str("Public keys must be ed25519"));
    let bytes = near_sdk::bs58::decode(encoded)
        .into_vec()
        .unwrap_or_else(|_| env::panic_str("Invalid base58 public key"));
    let key: [u8; 32] = bytes
        .try_into()
        .unwrap_or_else(|_| env::panic_str("Public keys must be 32 bytes"));
    require!(
        near_sdk::bs58::encode(key).into_string() == encoded,
        "Public key must be canonical base58"
    );
    key
}

fn parse_canonical_decimal(label: &str, value: &str, max: u128) -> u128 {
    let parsed = value
        .parse::<u128>()
        .unwrap_or_else(|_| env::panic_str(&format!("{label} must be an unsigned integer")));
    require!(
        parsed.to_string() == value && parsed <= max,
        format!("{label} must be a canonical in-range integer")
    );
    parsed
}

fn parse_signature_expiry(value: &str, now_ms: u64) -> u64 {
    parse_signature_expiry_within(value, now_ms, MAX_SIGNATURE_TTL_MS)
}

fn parse_signature_expiry_within(value: &str, now_ms: u64, max_ttl_ms: u64) -> u64 {
    let expires = parse_canonical_decimal("expires_at_ms", value, u64::MAX as u128) as u64;
    require!(expires > now_ms, "Signature expired");
    require!(
        expires - now_ms <= max_ttl_ms,
        "Signature expiry is too far ahead"
    );
    expires
}

fn signed_lines(fields: &[&str]) -> String {
    for field in fields {
        require!(
            !field.is_empty() && !field.contains(['\n', '\r']),
            "Signed fields must be non-empty single lines"
        );
    }
    fields.join("\n")
}

fn verify_ed25519(signature: &str, message: &str, public_key: &[u8; 32], error: &str) {
    use near_sdk::base64::Engine;
    let bytes = near_sdk::base64::engine::general_purpose::STANDARD
        .decode(signature)
        .unwrap_or_else(|_| env::panic_str(error));
    let signature: [u8; 64] = bytes.try_into().unwrap_or_else(|_| env::panic_str(error));
    require!(
        env::ed25519_verify(&signature, message.as_bytes(), public_key),
        error
    );
}

fn settled_event_data(ticket: &Ticket, include_rail: bool) -> near_sdk::serde_json::Value {
    let mut data = near_sdk::serde_json::json!({
        "ticket_id": ticket.ticket_id,
        "publication_id": ticket.publication_id,
        "vat_usdc_micro": ticket.vat_usdc_micro.0.to_string(),
        "platform_usdc_micro": ticket.platform_usdc_micro.0.to_string(),
        "creator_usdc_micro": ticket.creator_usdc_micro.0.to_string(),
    });
    if include_rail {
        data["rail"] = near_sdk::serde_json::json!(match ticket.rail {
            TicketRail::Crypto => "crypto",
            TicketRail::Card => "card",
        });
    }
    data
}

fn emit_market_v2_event(event: &str, data: near_sdk::serde_json::Value) {
    env::log_str(&format!(
        "EVENT_JSON:{}",
        near_sdk::serde_json::json!({
            "standard": "youtick_market",
            "version": "2.0.0",
            "event": event,
            "data": [data],
        })
    ));
}

impl Contract {
    /// Tickets that may hold devices: not refunded or voided, publication not taken down.
    fn playable_ticket(&self, ticket_id: &str) -> Ticket {
        let ticket = self
            .tickets
            .get(ticket_id)
            .unwrap_or_else(|| env::panic_str("Ticket not found"));
        require!(
            matches!(
                ticket.status,
                TicketStatus::Purchased
                    | TicketStatus::Watched
                    | TicketStatus::WatchedInEscrow
                    | TicketStatus::Released
            ),
            "Ticket is not playable"
        );
        let publication = self
            .publications
            .get(&ticket.publication_id)
            .expect("Publication not found");
        require!(
            publication.availability != PublicationAvailability::Takedown,
            "Publication is taken down"
        );
        ticket
    }

    fn verify_ticket_action(
        &self,
        ticket: &Ticket,
        action: &str,
        expires_at_ms: &str,
        fields: &[&str],
        signature: &str,
    ) {
        parse_signature_expiry(expires_at_ms, env::block_timestamp_ms());
        let network = self.network_id();
        let contract_id = env::current_account_id();
        let mut lines = vec![
            TICKET_SIGNATURE_DOMAIN,
            network.as_str(),
            contract_id.as_str(),
            action,
            ticket.ticket_id.as_str(),
            expires_at_ms,
        ];
        lines.extend_from_slice(fields);
        verify_ed25519(
            signature,
            &signed_lines(&lines),
            &parse_ed25519_key(&ticket.ticket_public_key),
            "Invalid ticket signature",
        );
    }

    fn revoke_ticket_device(&mut self, mut ticket: Ticket, session_public_key: String) {
        ticket
            .devices
            .retain(|device| device.session_public_key != session_public_key);
        ticket.device_epoch = ticket
            .device_epoch
            .checked_add(1)
            .expect("Device epoch overflow");
        self.tickets.insert(&ticket.ticket_id, &ticket);
        emit_market_v2_event(
            "device_revoked",
            near_sdk::serde_json::json!({
                "ticket_id": ticket.ticket_id,
                "session_public_key": session_public_key,
                "device_epoch": ticket.device_epoch.to_string(),
            }),
        );
    }

    /// Moves a released crypto ticket out of escrow: VAT and platform shares to their balances,
    /// the creator share to the creator balance.
    fn settle_ticket(&mut self, ticket: &Ticket) {
        self.escrow_balance = self
            .escrow_balance
            .checked_sub(ticket.gross_usdc_micro.0)
            .expect("Escrow balance underflow");
        self.tax_balance = self
            .tax_balance
            .checked_add(ticket.vat_usdc_micro.0)
            .expect("Tax balance overflow");
        self.platform_balance = self
            .platform_balance
            .checked_add(ticket.platform_usdc_micro.0)
            .expect("Platform balance overflow");
        // Only direct jobs use a wallet. Legacy credits remain with their original
        // creator even if a separate direct job happens to have the same creator ID.
        let payee = if is_direct_job(&ticket.publication_id) {
            self.get_creator_wallet(ticket.creator_id.clone())
                .expect("Missing bound Studio wallet")
        } else {
            ticket.creator_id.clone()
        };
        self.credit_creator(&payee, ticket.creator_usdc_micro.0);
    }

    fn credit_creator(&mut self, creator_id: &AccountId, amount: u128) {
        let balance = self
            .creator_balances
            .get(creator_id)
            .unwrap_or(0)
            .checked_add(amount)
            .expect("Creator balance overflow");
        self.creator_balances.insert(creator_id, &balance);
    }

    fn buy_ticket_v2(&mut self, amount: U128, purchase: PurchaseMessageV2) -> PromiseOrValue<U128> {
        require!(
            purchase.action == BUY_TICKET_V2_ACTION,
            "Unsupported transfer action"
        );
        assert_identifier("publication_id", &purchase.publication_id);
        let ticket_key = parse_ed25519_key(&purchase.ticket_public_key);
        let ticket_id = hex_sha256(&ticket_key);
        parse_ed25519_key(&purchase.device.session_public_key);
        assert_sha256("certificate_sha256", &purchase.device.certificate_sha256);
        let now = env::block_timestamp_ms();
        parse_signature_expiry(&purchase.device.expires_at_ms, now);
        parse_signature_expiry(&purchase.vat.expires_at_ms, now);
        let vat =
            parse_canonical_decimal("vat_usdc_micro", &purchase.vat.vat_usdc_micro, u128::MAX);
        let vat_key_version =
            parse_canonical_decimal("key_version", &purchase.vat.key_version, u32::MAX as u128)
                as u32;

        if self.new_purchases_paused()
            || (self.public_testnet_beta_state().is_some()
                && self.active_public_testnet_beta().is_none())
        {
            return PromiseOrValue::Value(amount);
        }
        let publication = self
            .publications
            .get(&purchase.publication_id)
            .expect("Publication not found");
        // An existing ticket_id (a reused key) returns the full amount and changes nothing.
        if publication.profile_id != PROFILE
            || publication.profile_config_sha256 != STREAM_PROFILE_HASH
            || publication.availability != PublicationAvailability::Active
            || amount != publication.price_usdc
            || (is_direct_job(&publication.publication_id)
                && self
                    .get_creator_wallet(publication.creator_id.clone())
                    .is_none())
            || self.tickets.get(&ticket_id).is_some()
        {
            return PromiseOrValue::Value(amount);
        }

        let network = self.network_id();
        let contract_id = env::current_account_id();
        let device_message = signed_lines(&[
            TICKET_SIGNATURE_DOMAIN,
            &network,
            contract_id.as_str(),
            "purchase_device",
            &ticket_id,
            &purchase.device.expires_at_ms,
            &purchase.publication_id,
            &purchase.device.session_public_key,
            &purchase.device.certificate_sha256,
        ]);
        verify_ed25519(
            &purchase.device.signature,
            &device_message,
            &ticket_key,
            "Invalid ticket signature",
        );
        let vat_key: [u8; 32] = self
            .vat_keys
            .get(&vat_key_version)
            .unwrap_or_else(|| env::panic_str("Unknown VAT key version"))
            .try_into()
            .expect("Invalid stored VAT key");
        let gross = amount.0.to_string();
        let vat_message = signed_lines(&[
            VAT_DOMAIN,
            &network,
            contract_id.as_str(),
            &ticket_id,
            &purchase.publication_id,
            &gross,
            &purchase.vat.vat_usdc_micro,
            &purchase.vat.expires_at_ms,
            &purchase.vat.key_version,
        ]);
        verify_ed25519(
            &purchase.vat.signature,
            &vat_message,
            &vat_key,
            "Invalid VAT attestation",
        );
        let split = split_ticket_amount(amount.0, vat);

        let ticket = Ticket {
            ticket_id: ticket_id.clone(),
            ticket_public_key: purchase.ticket_public_key,
            publication_id: purchase.publication_id.clone(),
            creator_id: publication.creator_id.clone(),
            rail: TicketRail::Crypto,
            status: TicketStatus::Purchased,
            gross_usdc_micro: amount,
            vat_usdc_micro: U128(split.vat),
            platform_usdc_micro: U128(split.platform),
            creator_usdc_micro: U128(split.creator),
            vat_key_version,
            purchased_at_ms: U64(now),
            device_epoch: 0,
            devices: vec![TicketDevice {
                session_public_key: purchase.device.session_public_key,
                certificate_sha256: purchase.device.certificate_sha256,
                authorized_at_ms: U64(now),
                expires_at_ms: U64(now
                    .checked_add(PLAYBACK_DEVICE_LIFETIME_MS)
                    .expect("Time overflow")),
            }],
            card: None,
        };
        debug_assert!(ticket.devices.len() <= MAX_TICKET_DEVICES);
        self.tickets.insert(&ticket_id, &ticket);
        self.escrow_balance = self
            .escrow_balance
            .checked_add(amount.0)
            .expect("Escrow balance overflow");
        // Tickets are never deleted and the contract pays their storage, so every purchase
        // keeps the emergency runway (a failed check panics and the buyer is refunded).
        self.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        emit_market_v2_event(
            "ticket_purchased",
            near_sdk::serde_json::json!({
                "ticket_id": ticket_id,
                "publication_id": purchase.publication_id,
                "creator_id": publication.creator_id,
                "rail": "crypto",
                "asset": self.usdc_contract_id(),
                "gross_usdc_micro": gross,
                "vat_usdc_micro": split.vat.to_string(),
                "net_usdc_micro": (amount.0 - split.vat).to_string(),
                "platform_usdc_micro": split.platform.to_string(),
                "creator_usdc_micro": split.creator.to_string(),
                "vat_key_version": vat_key_version.to_string(),
                "status": "purchased",
            }),
        );
        PromiseOrValue::Value(U128(0))
    }
}

fn studio_key_id(public_key: &str) -> AccountId {
    hex_sha256(format!("{STUDIO_DOMAIN}|{public_key}").as_bytes())
        .parse()
        .expect("Invalid Studio creator")
}

fn studio_signer_key(key_id: &AccountId) -> Vec<u8> {
    [STUDIO_SIGNER_PREFIX, key_id.as_bytes()].concat()
}

fn studio_google_key(creator: &AccountId) -> Vec<u8> {
    [STUDIO_GOOGLE_PREFIX, creator.as_bytes()].concat()
}

fn studio_authority_key(creator: &AccountId) -> Vec<u8> {
    [STUDIO_AUTHORITY_PREFIX, creator.as_bytes()].concat()
}

fn studio_authority(creator: &AccountId) -> Option<StudioAuthority> {
    read_raw(&studio_authority_key(creator))
}

fn studio_epoch(creator: &AccountId) -> u32 {
    studio_authority(creator).map_or(0, |authority| authority.epoch)
}

fn upload_epoch(job: &str) -> u32 {
    read_raw(&[STUDIO_JOB_EPOCH_PREFIX, job.as_bytes()].concat()).unwrap_or(0)
}

fn record_upload_epoch(job: &str, epoch: u32) {
    if epoch > 0 {
        write_raw(&[STUDIO_JOB_EPOCH_PREFIX, job.as_bytes()].concat(), &epoch);
    }
}

fn stale_studio_upload(job: &MediaJob) -> bool {
    job.status == MediaJobStatus::Authorized
        && is_direct_job(&job.job_id)
        && studio_epoch(&job.creator_id) != upload_epoch(&job.job_id)
}

// Reject noncanonical field encodings and all small-order keys before the host signature check.
// The two remaining y coordinates are from @noble/curves ED25519_TORSION_SUBGROUP.
fn valid_studio_key(mut y: [u8; 32]) -> bool {
    y[31] &= 0x7f;
    if (y[0] <= 1 && y[1..] == [0; 31]) || (y[0] >= 0xec && y[1..31] == [0xff; 30] && y[31] == 0x7f)
    {
        return false;
    }
    !matches!(
        y,
        [
            0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f, 0xba, 0x3c, 0x0b, 0x76, 0x0d, 0x10,
            0x67, 0x0f, 0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39, 0xcc, 0xc6, 0x4e, 0xc7, 0xfd, 0x77,
            0x92, 0xac, 0x03, 0x7a
        ] | [
            0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4, 0x89, 0xf2, 0xef,
            0x98, 0xf0, 0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6, 0x33, 0x39, 0xb1, 0x38, 0x02, 0x88,
            0x6d, 0x53, 0xfc, 0x05
        ]
    )
}

fn resolve_studio_key(public_key: &str) -> Option<(AccountId, [u8; 32])> {
    let key = parse_ed25519_key(public_key);
    if !valid_studio_key(key) {
        return None;
    }
    let original = studio_key_id(public_key);
    let creator =
        read_raw::<AccountId>(&studio_signer_key(&original)).unwrap_or_else(|| original.clone());
    match studio_authority(&creator) {
        Some(authority) if authority.creator_public_key != public_key => None,
        None if original != creator => None,
        _ => Some((creator, key)),
    }
}

fn studio_identity(public_key: &str) -> (AccountId, [u8; 32]) {
    resolve_studio_key(public_key).expect("Inactive Studio signer")
}

fn studio_wallet_key(creator_id: &AccountId) -> Vec<u8> {
    [STUDIO_WALLET_PREFIX, creator_id.as_bytes()].concat()
}

fn direct_job_key(job_id: &str) -> Vec<u8> {
    [DIRECT_JOB_PREFIX, job_id.as_bytes()].concat()
}

fn is_direct_job(job_id: &str) -> bool {
    env::storage_has_key(&direct_job_key(job_id))
}

fn public_testnet_beta_job_key(job_id: &str) -> Vec<u8> {
    [PUBLIC_TESTNET_BETA_JOB_PREFIX, job_id.as_bytes()].concat()
}

fn public_testnet_beta_day_key(creator_id: &AccountId, day: u64) -> Vec<u8> {
    [
        PUBLIC_TESTNET_BETA_DAY_PREFIX,
        format!("{creator_id}:{day}").as_bytes(),
    ]
    .concat()
}

fn read_raw<T: BorshDeserialize>(key: &[u8]) -> Option<T> {
    env::storage_read(key).map(|value| T::try_from_slice(&value).expect("Invalid raw state"))
}

fn assert_playback_session(session: &PlaybackSessionAuthorization) {
    assert_sha256("certificate_sha256", &session.certificate_sha256);
    let key: near_sdk::PublicKey = session
        .session_public_key
        .parse()
        .expect("Invalid playback device key");
    require!(
        key.curve_type() == near_sdk::CurveType::ED25519,
        "Invalid playback device key"
    );
    require!(
        session.authorization_duration_ms.0 == PLAYBACK_DEVICE_LIFETIME_MS,
        "Invalid playback device duration"
    );
}

fn playback_devices_key(account_id: &AccountId) -> Vec<u8> {
    [PLAYBACK_DEVICE_PREFIX, account_id.as_bytes()].concat()
}

fn role_rotation_key(role: GovernanceRole) -> Vec<u8> {
    let tag: &[u8] = match role {
        GovernanceRole::Admin => b"admin",
        GovernanceRole::Guardian => b"guardian",
        GovernanceRole::Platform => b"platform",
        GovernanceRole::TakedownAuthority => b"takedown-authority",
        GovernanceRole::PaymentOperator => b"payment-operator",
    };
    [ROLE_ROTATION_PREFIX, tag].concat()
}

fn write_raw<T: BorshSerialize>(key: &[u8], value: &T) {
    env::storage_write(
        key,
        &near_sdk::borsh::to_vec(value).expect("Failed to serialize raw state"),
    );
}

fn assert_identifier(label: &str, value: &str) {
    require!(
        !value.is_empty()
            && value.len() <= 128
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric()
                    || matches!(byte, b'-' | b'_' | b'.' | b':')),
        format!("{label} must be 1-128 ASCII identifier characters")
    );
}

fn assert_title(value: &str) {
    require!(
        !value.trim().is_empty() && value.len() <= 200,
        "title must be 1-200 bytes"
    );
}

fn assert_playback_id(value: &str) {
    require!(
        (6..=128).contains(&value.len())
            && value
                .bytes()
                .all(|byte| { byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_') }),
        "playback_id must be 6-128 URL-safe ASCII characters"
    );
}

fn assert_source_bytes(value: u128) {
    require!(
        (1..=PAID_SOURCE_MAX_BYTES).contains(&value),
        "expected_source_bytes must be between 1 and 20,000,000,000"
    );
}

fn upload_fee_usdc(source_bytes: u128) -> u128 {
    assert_source_bytes(source_bytes);
    (source_bytes.div_ceil(1_000_000_000) * UPLOAD_FEE_PER_GB_USDC).max(MIN_UPLOAD_FEE_USDC)
}

fn assert_paid_job_request(request: &PaidJobRequest) {
    assert_identifier("job_id", &request.job_id);
    assert_title(&request.title);
    assert_source_bytes(request.expected_source_bytes.0);
    assert_profile(&request.profile_id, &request.profile_config_sha256);
    assert_upload_key(
        &request.upload_public_key,
        request.upload_key_expires_at_ms.0,
    );
    require!(
        request.price_usdc.0 >= MIN_TICKET_PRICE_USDC,
        "USDC ticket price must be at least 5.000000"
    );
}

fn assert_upload_key(public_key: &str, expires_at_ms: u64) {
    require!(
        public_key.starts_with("ed25519:")
            && (40..=80).contains(&public_key.len())
            && public_key[8..].bytes().all(|byte| matches!(byte,
                b'1'..=b'9' | b'A'..=b'H' | b'J'..=b'N' | b'P'..=b'Z' | b'a'..=b'k' | b'm'..=b'z')),
        "Invalid upload public key"
    );
    require!(
        expires_at_ms > env::block_timestamp_ms(),
        "Upload key must not be expired"
    );
}

fn canonical_quote_message(quote: &CreatorFeeQuote) -> String {
    [
        quote.domain.clone(),
        quote.version.clone(),
        quote.network.clone(),
        quote.contract_id.to_string(),
        quote.creator_id.to_string(),
        quote.job_id.clone(),
        quote.expected_source_bytes.0.to_string(),
        quote.fee_usd_micro.0.to_string(),
        quote.near_usd_micro.0.to_string(),
        quote.fee_near_yocto.0.to_string(),
        quote.rate_source.clone(),
        quote.rate_timestamp_ms.0.to_string(),
        quote.expires_at_ms.0.to_string(),
        quote.quote_key_version.to_string(),
    ]
    .join("\n")
}

fn canonical_sponsored_upload_quote_message(quote: &SponsoredUploadQuote) -> String {
    [
        quote.domain.clone(),
        quote.version.clone(),
        quote.network.clone(),
        quote.contract_id.to_string(),
        quote.creator_id.to_string(),
        quote.job_id.clone(),
        quote.request_sha256.clone(),
        quote.expected_source_bytes.0.to_string(),
        quote.upload_fee_usdc.0.to_string(),
        quote.sponsor_fee_usdc.0.to_string(),
        quote.total_fee_usdc.0.to_string(),
        quote.delegate_receiver_id.to_string(),
        quote.delegate_method.clone(),
        quote.delegate_gas.0.to_string(),
        quote.delegate_deposit_yocto.0.to_string(),
        quote.issued_at_ms.0.to_string(),
        quote.quote_block_height.0.to_string(),
        quote.max_delegate_block_height.0.to_string(),
        quote.expires_at_ms.0.to_string(),
        quote.quote_key_version.to_string(),
    ]
    .join("\n")
}

fn paid_job_request_sha256(request: &PaidJobRequest) -> String {
    hex_sha256(
        &near_sdk::serde_json::to_vec(request).expect("Failed to serialize paid job request"),
    )
}

fn hex_sha256(value: &[u8]) -> String {
    env::sha256(value)
        .into_iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn job_matches_request(job: &MediaJob, request: &PaidJobRequest, quote: &CreatorFeeQuote) -> bool {
    job.creator_id == request.creator_id
        && job.title == request.title
        && job.price_usdc == request.price_usdc
        && job.expected_source_bytes == request.expected_source_bytes
        && job.profile_id == request.profile_id
        && job.profile_config_sha256 == request.profile_config_sha256
        && job.upload_public_key == request.upload_public_key
        && job.upload_key_expires_at_ms == request.upload_key_expires_at_ms
        && job.fee_asset == FeeAsset::Near
        && job.fee_amount == quote.fee_near_yocto
        && job.fee_usd_micro == quote.fee_usd_micro
        && job.fee_quote_hash.as_deref() == Some(quote.quote_id.as_str())
}

fn usdc_job_matches_request(
    job: &MediaJob,
    request: &PaidJobRequest,
    fee_usd_micro: u128,
    fee_quote_hash: Option<&str>,
) -> bool {
    job.creator_id == request.creator_id
        && job.title == request.title
        && job.price_usdc == request.price_usdc
        && job.expected_source_bytes == request.expected_source_bytes
        && job.profile_id == request.profile_id
        && job.profile_config_sha256 == request.profile_config_sha256
        && job.upload_public_key == request.upload_public_key
        && job.upload_key_expires_at_ms == request.upload_key_expires_at_ms
        && job.fee_asset == FeeAsset::Usdc
        && job.fee_amount.0 == fee_usd_micro
        && job.fee_usd_micro.0 == fee_usd_micro
        && job.fee_quote_hash.as_deref() == fee_quote_hash
}

fn emit_media_job_authorized(job: &MediaJob) {
    emit_market_event(
        "media_job_authorized",
        &format!("job:{}:{}:authorized", job.job_id, job.generation),
        near_sdk::serde_json::json!({
            "account_id": job.creator_id,
            "job_id": job.job_id,
            "generation": job.generation,
            "asset": fee_asset_name(&job.fee_asset),
            "amount": job.fee_amount,
            "fee_usd_micro": job.fee_usd_micro,
            "expected_source_bytes": job.expected_source_bytes,
            "price_usdc": job.price_usdc,
            "upload_key_expires_at_ms": job.upload_key_expires_at_ms,
            "fee_quote_hash": job.fee_quote_hash,
        }),
    );
}

fn fee_asset_name(asset: &FeeAsset) -> &'static str {
    match asset {
        FeeAsset::Usdc => "USDC",
        FeeAsset::Near => "NEAR",
        FeeAsset::CardUsd => "CARD_USD",
    }
}

fn emit_market_event(event: &str, idempotency_key: &str, mut data: near_sdk::serde_json::Value) {
    let fields = data.as_object_mut().expect("Event data must be an object");
    fields.insert(
        "contract_id".to_string(),
        near_sdk::serde_json::json!(env::current_account_id()),
    );
    fields.insert(
        "predecessor_account_id".to_string(),
        near_sdk::serde_json::json!(env::predecessor_account_id()),
    );
    fields.insert(
        "block_height".to_string(),
        near_sdk::serde_json::json!(env::block_height().to_string()),
    );
    fields.insert(
        "block_timestamp_ms".to_string(),
        near_sdk::serde_json::json!(env::block_timestamp_ms().to_string()),
    );
    fields.insert(
        "idempotency_key".to_string(),
        near_sdk::serde_json::json!(idempotency_key),
    );
    env::log_str(&format!(
        "EVENT_JSON:{}",
        near_sdk::serde_json::json!({
            "standard": "youtick_market",
            "version": "1.0.0",
            "event": event,
            "data": [data],
        })
    ));
}

fn emit_governance_event(event: &str, data: near_sdk::serde_json::Value) {
    emit_market_event(
        event,
        &format!(
            "governance:{event}:{}:{}",
            env::predecessor_account_id(),
            env::block_timestamp_ms()
        ),
        data,
    );
}

fn assert_profile(profile_id: &str, profile_config_sha256: &str) {
    require!(profile_id == PROFILE, "Unsupported paid-media profile");
    require!(
        profile_config_sha256 == STREAM_PROFILE_HASH,
        "Unsupported Stream profile"
    );
}

fn assert_sha256(label: &str, value: &str) {
    require!(
        value.len() == 64
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f')),
        format!("{label} must be lowercase SHA-256 hex")
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::test_utils::{get_logs, VMContextBuilder};
    use near_sdk::{testing_env, PromiseResult};

    fn account(value: &str) -> AccountId {
        value.parse().unwrap()
    }

    fn context(predecessor: &str) -> VMContextBuilder {
        let mut builder = VMContextBuilder::new();
        builder.current_account_id(account("market.testnet"));
        builder.predecessor_account_id(account(predecessor));
        builder.block_timestamp(1_785_589_300_000_000_000);
        builder
    }

    fn contract() -> Contract {
        testing_env!(context("market.testnet").build());
        Contract::new(MarketInitConfig {
            platform_account_id: account("platform.testnet"),
            bridge_account_id: account("bridge.testnet"),
            takedown_authority_id: account("governance.testnet"),
            admin_account_id: account("admin.testnet"),
            guardian_account_id: account("guardian.testnet"),
            quote_public_key: Base64VecU8(vec![1; 32]),
            quote_key_version: 1,
            near_operational_reserve: U128(1_000_000_000_000_000_000_000_000),
            tax_account_id: "tax.testnet".parse().unwrap(),
            vat_public_key: "ed25519:4nSjNY5gSbA4AExMyWg2ErPAwn2X4Vdo4nBNmxyZ9kzF".to_string(),
            vat_key_version: 1,
            payment_operator_id: "payments.testnet".parse().unwrap(),
        })
    }

    #[test]
    fn upgrade_marks_packed_ticket_state_as_incompatible_with_legacy_readers() {
        let mut market = contract();
        market.state_version = 3;
        testing_env!(context("admin.testnet").build());
        market.propose_code_upgrade("ab".repeat(32));
        env::state_write(&market);
        testing_env!(context("market.testnet").build());
        let upgraded = Contract::migrate();
        assert_eq!(upgraded.state_version, 4);
        assert!(upgraded.get_pending_code_upgrade().is_none());
        let mut expected = market.get_governance_state();
        expected.state_version = 4;
        assert_eq!(upgraded.get_governance_state(), expected);
    }

    #[test]
    fn only_stream_media_is_admitted() {
        assert_profile(
            PROFILE,
            "1128da32be3187c804326ef68a3c4c5344b47fc956a09ee88f8c0779ea5f4c64",
        );
        for hash in [
            "96197f502ab9777df0e1c1360803461c3f7e2809495ad575bfe338bc69f5bf77",
            "a6751ecd819f080430d3bea4cab0d7b906cd729993c925ae16c676433fe65752",
            "28ba12452dd2cc55e64baf73a3dbf665784eeb8fd87892163818513165bbd3b2",
            &"a".repeat(64),
        ] {
            assert!(std::panic::catch_unwind(|| assert_profile(PROFILE, hash)).is_err());
        }
    }

    #[test]
    fn upload_title_vectors_match_stream_validation() {
        let titles: serde_json::Value = serde_json::from_str(include_str!(
            "../../../protocol/paid-media-v1/upload-title-vectors.json"
        ))
        .unwrap();
        for vector in titles.as_array().unwrap() {
            let title = vector["title"].as_str().unwrap();
            let accepted = vector["accepted"].as_bool().unwrap();
            assert_eq!(
                std::panic::catch_unwind(|| assert_title(title)).is_ok(),
                accepted
            );
        }
    }

    fn public_beta_request(index: u32, creator: &str, source_bytes: u128) -> PaidJobRequest {
        PaidJobRequest {
            creator_id: account(creator),
            job_id: format!("public-job-{index}"),
            title: "Public beta".to_string(),
            price_usdc: U128(MIN_TICKET_PRICE_USDC),
            expected_source_bytes: U128(source_bytes),
            profile_id: PROFILE.to_string(),
            profile_config_sha256: STREAM_PROFILE_HASH.to_string(),
            upload_public_key: "ed25519:4nSjNY5gSbA4AExMyWg2ErPAwn2X4Vdo4nBNmxyZ9kzF".to_string(),
            upload_key_expires_at_ms: U64(1_785_675_700_000),
        }
    }

    fn public_beta_quote(request: &PaidJobRequest) -> SponsoredUploadQuote {
        SponsoredUploadQuote {
            domain: "youtick.sponsored-upload-quote".to_string(),
            version: "1".to_string(),
            network: "testnet".to_string(),
            contract_id: account("market.testnet"),
            creator_id: request.creator_id.clone(),
            job_id: request.job_id.clone(),
            request_sha256: paid_job_request_sha256(request),
            expected_source_bytes: request.expected_source_bytes,
            upload_fee_usdc: U128(MIN_UPLOAD_FEE_USDC),
            sponsor_fee_usdc: U128(SPONSORED_UPLOAD_FEE_USDC),
            total_fee_usdc: U128(MIN_UPLOAD_FEE_USDC + SPONSORED_UPLOAD_FEE_USDC),
            delegate_receiver_id: account(TESTNET_USDC),
            delegate_method: "ft_transfer_call".to_string(),
            delegate_gas: U64(SPONSORED_UPLOAD_DELEGATE_GAS),
            delegate_deposit_yocto: U128(1),
            issued_at_ms: U64(1_785_589_300_000),
            quote_block_height: U64(1),
            max_delegate_block_height: U64(2),
            expires_at_ms: U64(1_785_589_420_000),
            quote_key_version: 1,
            quote_id: format!("{:064x}", request.job_id.len()),
        }
    }

    #[test]
    fn selects_circle_usdc_from_network() {
        let contract = contract();
        assert_eq!(contract.get_usdc_contract_id(), account(TESTNET_USDC));
        let mut builder = context("market.near");
        builder.current_account_id(account("market.near"));
        testing_env!(builder.build());
        assert_eq!(contract.get_usdc_contract_id(), account(MAINNET_USDC));
    }

    #[test]
    fn public_beta_enforces_size_daily_global_and_absolute_deadline() {
        let contract = contract();
        write_raw(
            PUBLIC_TESTNET_BETA_STATE_KEY,
            &PublicTestnetBetaState {
                version: 1,
                started_at_ms: U64(1_785_589_300_000),
                upload_closes_at_ms: U64(1_786_712_500_000),
                ends_at_ms: U64(1_786_798_900_000),
                closed_at_ms: None,
                total_job_count: 0,
            },
        );

        let oversized = public_beta_request(99, "oversized.testnet", 1_000_000_001);
        assert!(std::panic::catch_unwind(|| {
            contract.admit_public_testnet_beta_job(&oversized, &public_beta_quote(&oversized));
        })
        .is_err());

        let first = public_beta_request(0, "creator-0.testnet", 1_000_000_000);
        contract.admit_public_testnet_beta_job(&first, &public_beta_quote(&first));
        let same_day = public_beta_request(12, "creator-0.testnet", 1);
        assert!(std::panic::catch_unwind(|| {
            contract.admit_public_testnet_beta_job(&same_day, &public_beta_quote(&same_day));
        })
        .is_err());

        for index in 1..PUBLIC_TESTNET_BETA_MAX_JOBS {
            let creator = format!("creator-{index}.testnet");
            let request = public_beta_request(index, &creator, 1_000_000_000);
            let marker =
                contract.admit_public_testnet_beta_job(&request, &public_beta_quote(&request));
            assert_eq!(marker.deadline_at_ms, U64(1_785_675_700_000));
        }
        assert_eq!(
            contract
                .public_testnet_beta_state()
                .unwrap()
                .total_job_count,
            PUBLIC_TESTNET_BETA_MAX_JOBS
        );

        let over_limit = public_beta_request(11, "creator-11.testnet", 1);
        assert!(std::panic::catch_unwind(|| {
            contract.admit_public_testnet_beta_job(&over_limit, &public_beta_quote(&over_limit));
        })
        .is_err());

        let mut closed_context = context("market.testnet");
        closed_context.block_timestamp(1_786_712_500_000_000_000);
        testing_env!(closed_context.build());
        let after_upload_close = public_beta_request(13, "creator-13.testnet", 1);
        assert!(std::panic::catch_unwind(|| {
            contract.admit_public_testnet_beta_job(
                &after_upload_close,
                &public_beta_quote(&after_upload_close),
            );
        })
        .is_err());
    }

    #[test]
    fn public_beta_start_requires_exact_storage_runway() {
        let mut contract = contract();
        env::storage_write(NEW_PURCHASES_PAUSED_KEY, &[1]);
        let storage_usage = env::storage_usage();
        let byte_cost = env::storage_byte_cost().as_yoctonear();
        let mut low = context("admin.testnet");
        low.storage_usage(storage_usage);
        low.account_balance(NearToken::from_yoctonear(
            contract.near_operational_reserve
                + (u128::from(storage_usage) + PUBLIC_TESTNET_BETA_START_RUNWAY_BYTES - 1)
                    * byte_cost,
        ));
        testing_env!(low.build());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            contract.start_public_testnet_beta();
        }))
        .is_err());

        let mut exact = context("admin.testnet");
        exact.storage_usage(storage_usage);
        exact.account_balance(NearToken::from_yoctonear(
            contract.near_operational_reserve
                + (u128::from(storage_usage) + PUBLIC_TESTNET_BETA_START_RUNWAY_BYTES) * byte_cost,
        ));
        testing_env!(exact.build());
        assert_eq!(contract.start_public_testnet_beta().total_job_count, 0);
    }

    #[test]
    fn failed_creator_withdraw_restores_liability() {
        let mut contract = contract();
        let creator_id = account("creator.testnet");
        contract.creator_balances.insert(&creator_id, &1_960_000);
        testing_env!(context("creator.testnet").build());
        let _ = contract.withdraw_creator_balance();
        assert!(get_logs()
            .last()
            .unwrap()
            .contains("creator_balance_withdrawal_started"));
        testing_env!(
            context("market.testnet").build(),
            near_sdk::test_vm_config(),
            near_sdk::RuntimeFeesConfig::test(),
            Default::default(),
            vec![PromiseResult::Failed],
        );
        assert!(!contract.on_creator_withdraw(
            creator_id.clone(),
            U128(1_960_000),
            "creator-withdrawal:creator.testnet:1960000:1785589300000".to_string(),
        ));
        assert_eq!(contract.get_creator_balance(creator_id), U128(1_960_000));
        assert!(get_logs()
            .last()
            .unwrap()
            .contains("creator_balance_withdrawal_failed"));
    }

    #[test]
    fn successful_creator_withdraw_emits_completion_with_the_started_id() {
        let mut contract = contract();
        let creator_id = account("creator.testnet");
        let withdrawal_id = "creator-withdrawal:creator.testnet:1960000:1785589300000".to_string();
        contract.creator_balances.insert(&creator_id, &1_960_000);
        testing_env!(context("creator.testnet").build());
        let _ = contract.withdraw_creator_balance();
        assert!(get_logs().last().unwrap().contains(&withdrawal_id));
        testing_env!(
            context("market.testnet").build(),
            near_sdk::test_vm_config(),
            near_sdk::RuntimeFeesConfig::test(),
            Default::default(),
            vec![PromiseResult::Successful(Vec::new())],
        );

        assert!(contract.on_creator_withdraw(
            creator_id.clone(),
            U128(1_960_000),
            withdrawal_id.clone(),
        ));
        assert_eq!(contract.get_creator_balance(creator_id), U128(0));
        let completed = get_logs().last().unwrap().to_owned();
        assert!(completed.contains("creator_balance_withdrawal_succeeded"));
        assert!(completed.contains(&withdrawal_id));
    }

    #[test]
    fn platform_usdc_withdraw_emits_started_event() {
        let mut contract = contract();
        contract.platform_balance = 40_000;
        testing_env!(context("platform.testnet").build());

        let _ = contract.withdraw_platform_balance();

        assert_eq!(contract.get_platform_balance(), U128(0));
        let started = get_logs().last().unwrap().to_owned();
        assert!(started.contains("platform_withdrawal_started"));
        assert!(started.contains(r#""asset":"USDC""#));
    }

    #[test]
    fn quote_key_rotation_is_platform_only_and_monotonic() {
        let mut contract = contract();
        testing_env!(context("attacker.testnet").build());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            contract.rotate_quote_public_key(2, Base64VecU8(vec![2; 32]));
        }))
        .is_err());
        testing_env!(context("platform.testnet").build());
        contract.rotate_quote_public_key(2, Base64VecU8(vec![2; 32]));
        assert_eq!(contract.get_quote_key_version(), 2);
        assert!(get_logs().last().unwrap().contains("quote_key_rotated"));
    }

    #[test]
    fn near_withdrawal_preserves_operational_reserve() {
        let mut contract = contract();
        contract.platform_near_balance = 100;
        let mut blocked = context("platform.testnet");
        blocked.storage_usage(0);
        blocked.account_balance(NearToken::from_yoctonear(
            contract.near_operational_reserve + 99,
        ));
        testing_env!(blocked.build());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = contract.withdraw_platform_near(U128(100));
        }))
        .is_err());
        assert_eq!(contract.get_platform_near_balance(), U128(100));

        let mut allowed = context("platform.testnet");
        allowed.storage_usage(0);
        allowed.account_balance(NearToken::from_yoctonear(
            contract.near_operational_reserve + 100,
        ));
        testing_env!(allowed.build());
        let _ = contract.withdraw_platform_near(U128(100));
        assert_eq!(contract.get_platform_near_balance(), U128(0));
        assert!(get_logs()
            .last()
            .unwrap()
            .contains("platform_withdrawal_started"));
    }

    #[test]
    fn storage_reserve_status_matches_the_withdrawal_guard() {
        let contract = contract();
        let storage_usage = 10;
        let runway_bytes = PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES;
        let storage_byte_cost = env::storage_byte_cost().as_yoctonear();
        let mut covered = context("market.testnet");
        covered.storage_usage(storage_usage);
        covered.account_balance(NearToken::from_yoctonear(
            contract.near_operational_reserve
                + (u128::from(storage_usage) + runway_bytes) * storage_byte_cost,
        ));
        testing_env!(covered.build());

        let status = contract.get_storage_reserve_status();
        assert_eq!(status.storage_usage_bytes, U64(storage_usage));
        assert_eq!(
            status.storage_stake_yocto,
            U128(u128::from(storage_usage) * storage_byte_cost)
        );
        assert_eq!(
            status.operational_reserve_yocto,
            U128(contract.near_operational_reserve)
        );
        assert_eq!(
            status.reserve_headroom_yocto,
            U128(runway_bytes * storage_byte_cost)
        );
        assert_eq!(status.reserve_runway_bytes, U128(runway_bytes));
        assert!(status.reserve_covered);
        contract.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);

        let mut below_beta_floor = context("market.testnet");
        below_beta_floor.storage_usage(storage_usage);
        below_beta_floor.account_balance(NearToken::from_yoctonear(
            contract.near_operational_reserve
                + (u128::from(storage_usage) + runway_bytes - 1) * storage_byte_cost,
        ));
        testing_env!(below_beta_floor.build());
        assert!(std::panic::catch_unwind(|| {
            contract.assert_runway(PUBLIC_TESTNET_BETA_EMERGENCY_RUNWAY_BYTES);
        })
        .is_err());

        let mut uncovered = context("market.testnet");
        uncovered.storage_usage(storage_usage);
        uncovered.account_balance(NearToken::from_yoctonear(
            contract.near_operational_reserve + u128::from(storage_usage) * storage_byte_cost - 1,
        ));
        testing_env!(uncovered.build());
        let status = contract.get_storage_reserve_status();
        assert!(!status.reserve_covered);
        assert_eq!(status.reserve_headroom_yocto, U128(0));
        assert_eq!(status.reserve_runway_bytes, U128(0));
    }
}
