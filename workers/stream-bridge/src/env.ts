export interface Env {
    CF_VERSION_METADATA: WorkerVersionMetadata;
    VIDEO_ENVIRONMENT?: string;
    MEDIA_BRIDGE_ENABLED?: string;
    MEDIA_NEW_UPLOADS_ENABLED?: string;
    MEDIA_PLAYBACK_ISSUANCE_ENABLED?: string;
    MEDIA_PROVIDER_MUTATIONS_ENABLED?: string;
    MEDIA_OPERATOR_MUTATIONS_ENABLED?: string;
    MEDIA_OPERATOR_JOB_ID?: string;
    MEDIA_ARCHIVE_VOIDED_WATCH?: string;
    MEDIA_PUBLICATION_RECOVERY_SHA256?: string;
    // 'v2' points this deployment at contracts/market-v2 (tickets); any other value disables the application routes.
    MARKET_PROTOCOL?: string;
    MEDIA_PLAYBACK_V3_ENABLED?: string;
    // Scheduled release_expired for V2 tickets older than 30 days (reads MARKET_READ_MODEL).
    MARKET_V2_RELEASE_ENABLED?: string;
    MEDIA_CREATOR_ALLOWLIST?: string;
    MEDIA_MONTHLY_OPERATION_BUDGET_USD_MICROS?: string;
    MEDIA_JOB_OPERATION_RESERVATION_USD_MICROS?: string;
    MEDIA_OPERATOR_ID?: string;
    MEDIA_OPERATOR_TOKEN?: string;
    MEDIA_OPERATOR_TOKEN_PREVIOUS?: string;
    MEDIA_WEBHOOK_QUEUE_ENABLED?: string;
    MEDIA_WEBHOOK_QUEUE_BATCH_SIZE?: string;
    MEDIA_WEBHOOK_QUEUE_BATCH_TIMEOUT_SECONDS?: string;
    MEDIA_WEBHOOK_QUEUE_MAX_RETRIES?: string;
    MEDIA_WEBHOOK_QUEUE_MAX_CONCURRENCY?: string;
    MEDIA_WEBHOOK_QUEUE_RETENTION_SECONDS?: string;
    MEDIA_WEBHOOK_QUEUE_DLQ?: string;
    MEDIA_EVENTS?: Queue;
    ALLOWED_ORIGINS?: string;
    NEAR_NETWORK?: string;
    NEAR_AUTH_CLIENT_ID?: string;
    DIRECT_LOGIN_ENABLED?: string;
    DIRECT_STREAM_EVENTS_ENABLED?: string;
    DIRECT_STREAM_SUBSCRIPTION_ID?: string;
    NEAR_RPC_URL?: string;
    MARKET_CONTRACT_ID?: string;
    NEAR_OPERATOR_ACCOUNT_ID?: string;
    /** Secret. Primary Bridge key, optionally followed by up to three comma-separated watch-only keys. */
    NEAR_OPERATOR_PRIVATE_KEY?: string;
    NEAR_OPERATOR_KEY_EPOCH?: string;
    MULTI_ASSET_PAYMENTS_MODE?: string;
    MULTI_ASSET_PAYMENT_ASSET_IDS?: string;
    ONECLICK_API_KEY?: string;
    STREAM_CONTROL?: DurableObjectNamespace;
    UPLOAD_JOB_ARCHIVE_ENABLED?: string;
    OPERATOR_OUTBOX_ARCHIVE_ENABLED?: string;
    MARKET_READ_MODEL?: D1Database;
    /** Optional payment service read-only credential, separate from operator permissions. */
    CARD_EARNINGS_TOKEN?: string;
    /** Dedicated read-only credential for the isolated direct testnet payment service. */
    DIRECT_CARD_EARNINGS_TOKEN?: string;
    PUBLIC_BETA_RATE_LIMITER?: RateLimit;
    // Cloudflare Stream adapter (M2). New intents select it only with the flag on and the
    // paid-media-v1 Stream descriptor hash; with the flag on, Market V2 is Stream-only (OD19).
    MEDIA_PROVIDER_STREAM_ENABLED?: string;
    STREAM_ACCOUNT_ID?: string;
    STREAM_API_TOKEN?: string;
    STREAM_CUSTOMER_CODE?: string;
    STREAM_SIGNING_KEY_ID?: string;
    STREAM_SIGNING_PUBLIC_KEY?: string;
    STREAM_SIGNING_KEY_PEM?: string;
    STREAM_WEBHOOK_SECRET?: string;
    STREAM_WEBHOOK_SECRET_PREVIOUS?: string;
    STREAM_MAX_DURATION_SECONDS?: string;
    STREAM_STORAGE_MINUTES_CAPACITY?: string;
    STREAM_RESERVATION_SECONDS_BUDGET?: string;
    STREAM_STUCK_TIMEOUT_MS?: string;
}
