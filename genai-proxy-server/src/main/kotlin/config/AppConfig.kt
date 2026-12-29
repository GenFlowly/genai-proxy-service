package com.genflowly.config

/**
 * All environment-derived configuration, read once at startup and injected via
 * Koin. Classes must take the values they need through their constructors
 * instead of calling System.getenv themselves.
 */
data class AppConfig(
    val awsRegion: String,
    val retrievalServerUrl: String,
    /** Null when ENCODING_SERVER_URL is unset — callers skip encoding-server work. */
    val encodingServerUrl: String?,
    val kmsKeyId: String,
    /** The RSA key that seals connector keys on the device (SEALING_KMS_KEY_ID); null: sealed keys can't be stored. */
    val sealingKmsKeyId: String? = null,
    /** Empty when ATTACHMENTS_BUCKET is unset — attachment presigning then fails at call time. */
    val attachmentsBucket: String,
    /** The Mac app's releases bucket (RELEASES_BUCKET); empty when unset, and there are no releases then. */
    val releasesBucket: String = "",
    /** How long a presigned URL the Mac's blob sync is handed stays good (SYNC_BLOB_URL_SECONDS). */
    val syncBlobUrlSeconds: Long = DEFAULT_SYNC_BLOB_URL_SECONDS,
    val adminEmails: Set<String>,
    val adminCustomerIds: Set<String>,
    /** Auth0 SPA tenant domain (JWKS issuer host). Null only when auth is unconfigured. */
    val auth0Domain: String?,
    /** Expected Auth0 API audience on incoming JWTs. Null only when auth is unconfigured. */
    val auth0Audience: String?,
    /** Auth0 application clientIds whose tokens belong to the web app (matched against azp). */
    val reactAppAuth0ClientIds: Set<String>,
    /** Auth0 application clientIds whose tokens belong to the admin panel (matched against azp). */
    val adminPanelAuth0ClientIds: Set<String>,
    /**
     * AUTH0_DESKTOP_CLIENT_IDS: the Mac app's own Auth0 applications. Their tokens act on the
     * web-app account; when set, only they may register a Mac and receive its keys. Empty: any.
     */
    val desktopAuth0ClientIds: Set<String> = emptySet(),
    /** DEVICE_KEY_PROOF_REQUIRED: key delivery needs the Mac's signed device challenge, not just its user agent. */
    val deviceKeyProofRequired: Boolean = false,
    /** Email domain required for admin-panel accounts (no leading @). */
    val adminEmailDomain: String,
    /**
     * AUTH0_ADMIN_CONNECTIONS: the Auth0 connections an admin may sign in with, as the sub's prefix
     * before '|' ("auth0", "google-oauth2"), lowercase. An email admin on any other connection is not
     * an admin. Empty: any connection. ADMIN_CUSTOMER_IDS are not limited by it.
     */
    val adminConnections: Set<String> = emptySet(),
    /** Deployment environment from APP_ENV: "production" on the prod Fly app, "development" otherwise. */
    val environment: String,
    /** Versioned bucket of batch-mode note documents (CUSTOMER_DOCUMENTS_BUCKET); null skips its purge. */
    val customerDocumentsBucket: String? = null,
    /** Auth0 Management API credentials for deleting a user's login; null unless all of AUTH0_MGMT_* are set. */
    val auth0Management: Auth0ManagementConfig? = null,
    /** SNS topic that emails the support inbox; null skips the email for a content report. */
    val supportTopicArn: String? = null,
    /**
     * Browser origins allowed to call /api/v1/admin (ADMIN_PANEL_ORIGINS), lowercase,
     * no trailing slash. Empty: every cross-origin browser call to an admin route is refused.
     */
    val adminPanelOrigins: Set<String> = emptySet(),
    /** CUSTOMER_CLASS_MIGRATION: "apply", "off", or anything else for a dry run (see CustomerClassBackfill). */
    val customerClassMigration: String? = null,
    /**
     * KEY_ADDRESS_MIGRATION: "apply" refuses a connector's key that names no address and gives every
     * key stored without one its list; "off" does neither; anything else counts what "apply" would
     * change (see KeyAddressMigration).
     */
    val keyAddressMigration: String? = null,
    /**
     * PAYGO_ENABLED: whether customer classes are in force (PAYGO on platform
     * keys, the FREE caps). Off unless set to "true": every customer then runs
     * as BYOK, on their own keys with no limits, whatever their profile says.
     */
    val paygoEnabled: Boolean = false,
    /**
     * PLATFORM_VECTOR_DB_HOST_SUFFIXES: host suffixes a platform vector DB
     * cluster's endpoint may have; null keeps Zilliz Cloud's (VectorDbEndpoints).
     */
    val vectorDbHostSuffixes: List<String>? = null,
    /**
     * CONTEXT_BUDGET_TOKEN_CAP: caps the thread budget B of every model at
     * this many tokens, so a test stack reaches the snapshot pin in a few
     * turns. Unset in deployed environments: each model's catalog window
     * sets B.
     */
    val contextBudgetTokenCap: Int? = null,
    /** ENGINE_PATH_ACCOUNTS: customer ids whose turns take the engine path (EnginePathSwitch). */
    val enginePathAccounts: Set<String> = emptySet(),
    /** ENGINE_PATH_ALL: "true" sends every account's turns to the engine path unless the account opts out. */
    val enginePathAll: Boolean = false,
    /** REFUSE_PLAINTEXT_TOOL_CREDENTIALS: "true" refuses tool keys that aren't sealed on the device (UA-593). */
    val refusePlaintextToolCredentials: Boolean = false,
    /** REFUSE_PLAINTEXT_VENDOR_KEYS: "true" refuses LLM, embedding and vector-DB keys that aren't sealed on the device (UA-635). */
    val refusePlaintextVendorKeys: Boolean = false,
    /** SYNC_VECTORS_MAX_ROWS: the most vector rows one Mac push may carry (UA-637). */
    val syncVectorsMaxRows: Int = DEFAULT_SYNC_VECTORS_MAX_ROWS,
    /**
     * EMBEDDING_DEFAULT_MODELS: the model an embedding key embeds with until the account chooses one, per
     * provider ("voyage=voyage-4-large,openai=text-embedding-3-small"); EmbeddingConstants fills what is unset.
     */
    val embeddingDefaultModels: Map<String, String> = emptyMap(),
    /** DEVICE_MAX_ACTIVE: the most Macs an account may hold registered and not revoked. */
    val deviceMaxActive: Int = DEFAULT_DEVICE_MAX_ACTIVE,
    /** DEVICE_REGISTRATIONS_PER_HOUR: the most new Macs an account may register in any hour. */
    val deviceRegistrationsPerHour: Int = DEFAULT_DEVICE_REGISTRATIONS_PER_HOUR,
    /** DEVELOPER_API_KEY_TTL_DAYS: how long a developer API key works after it is made. */
    val developerApiKeyTtlDays: Long = DEFAULT_DEVELOPER_API_KEY_TTL_DAYS,
    /** ENGINE_SERVICE_KEY: the key every call to the engine is signed with (UA-679); null sends them unsigned. */
    val engineServiceKey: SecretValue? = null,
    /** CONTENT_REPORT_RETENTION_DAYS: how long a content report is kept after it was filed or last resolved. */
    val contentReportRetentionDays: Long = DEFAULT_CONTENT_REPORT_RETENTION_DAYS,
    /**
     * VECTOR_PURGE_ESCALATION_DAYS: how long after a deletion was asked for a vector DB that still
     * can't be reached flags the job vectors_unreachable and tells support; the job keeps retrying.
     */
    val vectorPurgeEscalationDays: Long = DEFAULT_VECTOR_PURGE_ESCALATION_DAYS,

    /** The stage's index (IndexConfig.fromEnv); null where there is none, and then it is told of nothing. */
    val index: IndexConfig? = null,

    /** How the API answers browsers and callers (ServingConfig.fromEnv). */
    val serving: ServingConfig = ServingConfig(),
    /** How long a database call may wait for an answer; each field names its variable. */
    val database: DatabaseTimeLimits = DatabaseTimeLimits(),
) {
    val isProduction: Boolean get() = environment == "production"

    /** Whether user content may be logged: LOG_CONTENT=true, outside production only (ServingConfig). */
    val logContent: Boolean get() = serving.logContent

    /**
     * Maps a JWT azp claim (the Auth0 application the token was issued to) to
     * the profile client identifier, or null when the azp is not configured —
     * callers then fall back to sub-only resolution.
     */
    fun clientAppForAzp(azp: String?): String? {
        val normalized = azp?.trim()?.lowercase() ?: return null
        return when (normalized) {
            in reactAppAuth0ClientIds -> CLIENT_REACT_APP
            in desktopAuth0ClientIds -> CLIENT_REACT_APP
            in adminPanelAuth0ClientIds -> CLIENT_ADMIN_PANEL
            else -> null
        }
    }

    companion object {
        const val CLIENT_REACT_APP = "REACT_APP"
        const val DEFAULT_SYNC_BLOB_URL_SECONDS = 15L * 60
        const val CLIENT_ADMIN_PANEL = "ADMIN_PANEL"
        const val DEFAULT_SYNC_VECTORS_MAX_ROWS = 200
        const val DEFAULT_DEVICE_MAX_ACTIVE = 10
        const val DEFAULT_DEVICE_REGISTRATIONS_PER_HOUR = 5
        const val DEFAULT_DEVELOPER_API_KEY_TTL_DAYS = 90L
        const val DEFAULT_CONTENT_REPORT_RETENTION_DAYS = 90L
        const val DEFAULT_VECTOR_PURGE_ESCALATION_DAYS = 7L

        fun fromEnv(): AppConfig = AppConfig(
            awsRegion = System.getenv("AWS_REGION") ?: "us-east-1",
            retrievalServerUrl = System.getenv("RETRIEVAL_SERVER_URL") ?: "http://retrieval-server:5001",
            encodingServerUrl = System.getenv("ENCODING_SERVER_URL")?.takeIf { it.isNotBlank() },
            kmsKeyId = System.getenv("KMS_KEY_ID") ?: error("KMS_KEY_ID is not set"),
            sealingKmsKeyId = System.getenv("SEALING_KMS_KEY_ID")?.trim()?.takeIf { it.isNotEmpty() },
            attachmentsBucket = System.getenv("ATTACHMENTS_BUCKET") ?: "",
            releasesBucket = System.getenv("RELEASES_BUCKET")?.trim().orEmpty(),
            syncBlobUrlSeconds = System.getenv("SYNC_BLOB_URL_SECONDS")?.trim()?.toLongOrNull()?.takeIf { it > 0 } ?: DEFAULT_SYNC_BLOB_URL_SECONDS,
            adminEmails = envList("ADMIN_EMAILS"),
            adminCustomerIds = envList("ADMIN_CUSTOMER_IDS"),
            auth0Domain = System.getenv("AUTH0_SPA_DOMAIN"),
            auth0Audience = System.getenv("AUTH0_API_AUDIENCE"),
            reactAppAuth0ClientIds = envList("AUTH0_REACT_APP_CLIENT_IDS"),
            adminPanelAuth0ClientIds = envList("AUTH0_ADMIN_PANEL_CLIENT_IDS"),
            desktopAuth0ClientIds = envList("AUTH0_DESKTOP_CLIENT_IDS"),
            deviceKeyProofRequired = System.getenv("DEVICE_KEY_PROOF_REQUIRED")?.trim().equals("true", ignoreCase = true),
            adminConnections = envList("AUTH0_ADMIN_CONNECTIONS"),
            adminEmailDomain = System.getenv("ADMIN_EMAIL_DOMAIN")?.trim()?.removePrefix("@")?.lowercase()
                ?.takeIf { it.isNotEmpty() } ?: "genflowly.com",
            environment = ServingConfig.environmentOf(System.getenv("APP_ENV")),
            customerDocumentsBucket = System.getenv("CUSTOMER_DOCUMENTS_BUCKET")?.trim()?.takeIf { it.isNotEmpty() },
            auth0Management = auth0ManagementFromEnv(),
            supportTopicArn = System.getenv("SUPPORT_TOPIC_ARN")?.trim()?.takeIf { it.isNotEmpty() },
            adminPanelOrigins = envList("ADMIN_PANEL_ORIGINS").map { it.trimEnd('/') }.toSet(),
            customerClassMigration = System.getenv("CUSTOMER_CLASS_MIGRATION"),
            keyAddressMigration = System.getenv("KEY_ADDRESS_MIGRATION"),
            paygoEnabled = System.getenv("PAYGO_ENABLED")?.trim().equals("true", ignoreCase = true),
            vectorDbHostSuffixes = envList("PLATFORM_VECTOR_DB_HOST_SUFFIXES").toList().takeIf { it.isNotEmpty() },
            contextBudgetTokenCap = System.getenv("CONTEXT_BUDGET_TOKEN_CAP")?.trim()?.toIntOrNull()?.takeIf { it > 0 },
            enginePathAccounts = envList("ENGINE_PATH_ACCOUNTS"),
            enginePathAll = System.getenv("ENGINE_PATH_ALL")?.trim().equals("true", ignoreCase = true),
            refusePlaintextToolCredentials = System.getenv("REFUSE_PLAINTEXT_TOOL_CREDENTIALS")?.trim().equals("true", ignoreCase = true),
            refusePlaintextVendorKeys = System.getenv("REFUSE_PLAINTEXT_VENDOR_KEYS")?.trim().equals("true", ignoreCase = true),
            syncVectorsMaxRows = System.getenv("SYNC_VECTORS_MAX_ROWS")?.trim()?.toIntOrNull()?.takeIf { it > 0 } ?: DEFAULT_SYNC_VECTORS_MAX_ROWS,
            embeddingDefaultModels = envList("EMBEDDING_DEFAULT_MODELS").mapNotNull { entry ->
                entry.split("=", limit = 2).takeIf { it.size == 2 && it[1].isNotBlank() }?.let { it[0].trim().lowercase() to it[1].trim() }
            }.toMap(),
            deviceMaxActive = positiveInt("DEVICE_MAX_ACTIVE") ?: DEFAULT_DEVICE_MAX_ACTIVE,
            deviceRegistrationsPerHour = positiveInt("DEVICE_REGISTRATIONS_PER_HOUR") ?: DEFAULT_DEVICE_REGISTRATIONS_PER_HOUR,
            developerApiKeyTtlDays = positiveInt("DEVELOPER_API_KEY_TTL_DAYS")?.toLong() ?: DEFAULT_DEVELOPER_API_KEY_TTL_DAYS,
            engineServiceKey = System.getenv("ENGINE_SERVICE_KEY")?.trim()?.takeIf { it.isNotEmpty() }?.let(::SecretValue),
            contentReportRetentionDays = System.getenv("CONTENT_REPORT_RETENTION_DAYS")?.trim()?.toLongOrNull()?.takeIf { it > 0 }
                ?: DEFAULT_CONTENT_REPORT_RETENTION_DAYS,
            vectorPurgeEscalationDays = positiveInt("VECTOR_PURGE_ESCALATION_DAYS")?.toLong() ?: DEFAULT_VECTOR_PURGE_ESCALATION_DAYS,

            index = IndexConfig.fromEnv(),
            serving = ServingConfig.fromEnv(ServingConfig.environmentOf(System.getenv("APP_ENV"))),
            database = DatabaseTimeLimits.fromEnv(),
        )

        private fun positiveInt(name: String): Int? = System.getenv(name)?.trim()?.toIntOrNull()?.takeIf { it > 0 }

        private fun auth0ManagementFromEnv(): Auth0ManagementConfig? {
            val domain = System.getenv("AUTH0_MGMT_DOMAIN")?.trim()?.removePrefix("https://")?.trimEnd('/')
            val clientId = System.getenv("AUTH0_MGMT_CLIENT_ID")?.trim()
            val clientSecret = System.getenv("AUTH0_MGMT_CLIENT_SECRET")?.trim()
            if (domain.isNullOrEmpty() || clientId.isNullOrEmpty() || clientSecret.isNullOrEmpty()) return null
            return Auth0ManagementConfig(domain, clientId, clientSecret)
        }

        private fun envList(name: String): Set<String> =
            System.getenv(name)
                ?.split(",")
                ?.map { it.trim().lowercase() }
                ?.filter { it.isNotEmpty() }
                ?.toSet()
                ?: emptySet()
    }
}

/** A secret from the environment; it never prints, so a logged config can't carry it. */
class SecretValue(val value: String) {
    override fun toString(): String = "SecretValue(***)"
    override fun equals(other: Any?): Boolean = other is SecretValue && other.value == value
    override fun hashCode(): Int = value.hashCode()
}

/**
 * A machine-to-machine Auth0 application authorized for the Management API
 * with the delete:users scope. [domain] is the tenant's canonical domain
 * (e.g. genflowly.us.auth0.com), which the Management API audience requires.
 */
data class Auth0ManagementConfig(val domain: String, val clientId: String, val clientSecret: String) {
    override fun toString(): String = "Auth0ManagementConfig(domain=$domain, clientId=$clientId, clientSecret=***)"
}
