package com.genflowly.service

import com.genflowly.config.AppConfig
import com.genflowly.models.api.AIConfigPreferences
import com.genflowly.models.api.OnboardCustomerResponse
import com.genflowly.repository.CustomerProfileRepository
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import com.genflowly.models.AIConfig
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.models.generateCustomerId
import com.genflowly.observability.Metrics
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_EMAIL_LOWER_KEY
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.RefusedException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.forbidden
import com.genflowly.providers.Auth0UserInfo
import com.genflowly.utils.adminEmailOf
import com.genflowly.utils.isAdminProfile
import com.genflowly.utils.profileName
import com.genflowly.utils.profilePictureUrl
import kotlinx.coroutines.CancellationException
import mu.KotlinLogging
import software.amazon.awssdk.core.exception.SdkException
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant

private val logger = KotlinLogging.logger {}

/**
 * Version of what the AI data consent screen discloses. Bump it when a new kind
 * of recipient or data is added, and every customer is asked again.
 */
const val CURRENT_AI_DATA_CONSENT_VERSION = 1

/**
 * The customer profile domain: onboarding orchestration, profile reads,
 * username/discoverability settings, user search and AI-config preferences.
 * Credentials live in CustomerCredentialsService; instructions in
 * InstructionService; graphs in GraphService.
 */
class CustomerProfileService(
    private val customerProfileRepository: CustomerProfileRepository,
    private val customerCredentialsService: CustomerCredentialsService,
    private val instructionService: InstructionService,
    private val appConfig: com.genflowly.config.AppConfig,
    private val cacheVersionService: CacheVersionService,
    private val authCache: AuthCache = AuthCache(),
    private val accounts: CustomerAccountCache =
        CustomerAccountCache(customerProfileRepository, paygoEnabled = appConfig.paygoEnabled),
    /** A FREE customer's usage against the caps, for /onboard. */
    private val paygoCaps: PaygoCapService? = null,
    private val olderItems: OlderItems? = null,
) {

    suspend fun savePreferences(
        customerId: String,
        preferredModels: List<AIConfig>?,
        otherPreferences: Map<String, String>?,
        embeddingMode: String? = null,
        embeddingModel: String? = null,
        preferredAgentId: String? = null,
        memoryLearnFromChats: Boolean? = null,
        memoryLearnFromNotes: Boolean? = null,
        memoryUseInReplies: Boolean? = null,
        indexChats: Boolean? = null,
        preferredCodeAgentId: String? = null,
        context: com.genflowly.models.ContextPreferences? = null
    ) {
        if (!embeddingModel.isNullOrBlank()) olderItems?.noteFamily(customerId)
        customerProfileRepository.savePreferences(
            customerId,
            preferredModels,
            otherPreferences,
            embeddingMode,
            embeddingModel,
            preferredAgentId,
            memoryLearnFromChats,
            memoryLearnFromNotes,
            memoryUseInReplies,
            indexChats,
            preferredCodeAgentId,
            context
        )
    }

    /** The account's context settings, defaults filling what was never set. */
    suspend fun getContextSettings(customerId: String): com.genflowly.models.ContextSettings =
        customerProfileRepository.getContextSettings(customerId)

    suspend fun replaceUnusableEmbeddingModel(customerId: String, from: String, to: String) {
        olderItems?.noteFamily(customerId)
        customerProfileRepository.replaceUnusableEmbeddingModel(customerId, from, to)
    }

    /** Whether the customer's chats may go to their vector database, as stored now; throws when it can't be read. */
    suspend fun indexesChats(customerId: String): Boolean = customerProfileRepository.indexesChats(customerId)

    suspend fun getAIConfigPreferences(customerId: String): AIConfigPreferences? {
        return customerProfileRepository.getAIConfigPreferences(customerId)
    }

    /**
     * Resolve the customerId for an Auth0 token. The same person (sub) holds a
     * separate customer account per app, so when the token's azp maps to a known
     * app the lookup is keyed by (sub, client) — an admin-panel token can never
     * resolve to the web-app account or vice versa. An unmapped azp falls back
     * to sub-only resolution for backward compatibility.
     */
    suspend fun getCustomerIdForToken(sub: String, azp: String?): String? =
        resolveIdentity(sub, azp)?.customerId

    /**
     * The [AuthIdentity] of an Auth0 token, from [authCache] or one profile
     * read: GetItem on (sub, client) when the azp maps to an app, else the
     * sub-only query. A missing profile is not cached, so a new account
     * resolves on its next request. No cross-app fallback: a missing profile
     * means this app's account doesn't exist yet and the frontend must onboard it.
     */
    suspend fun resolveIdentity(sub: String, azp: String?): AuthIdentity? {
        val client = appConfig.clientAppForAzp(azp)
        val source = client?.lowercase() ?: "sub_only"
        var read = false
        val identity = authCache.getOrLoad(
            sub,
            client ?: AuthCache.ANY_CLIENT,
            load = {
                val item = if (client != null) {
                    customerProfileRepository.getAuthProfile(sub, client)
                } else {
                    customerProfileRepository.queryCustomerProfileBySub(sub)
                }
                item?.let { identityOf(sub, it) }?.also { identity ->
                    val adminPanel = (client ?: item["client"]?.s()) == AppConfig.CLIENT_ADMIN_PANEL
                    accounts.remember(identity.customerId, CustomerAccount.fromStored(identity.accountClass, identity.tier, adminPanel))
                }
            },
            cached = { read = !it }
        )
        val status = when {
            !read -> "cached"
            identity == null -> "missing"
            else -> "read"
        }
        Metrics.count("auth_identity_total", 1.0, "status" to status, "source" to source)
        return identity
    }

    private fun identityOf(sub: String, item: Map<String, software.amazon.awssdk.services.dynamodb.model.AttributeValue>): AuthIdentity? {
        val customerId = item["customerId"]?.s() ?: return null
        return AuthIdentity(
            customerId = customerId,
            accountClass = item["accountClass"]?.s()?.takeIf { paygoEnabled },
            tier = item["tier"]?.s()?.takeIf { paygoEnabled },
            isAdmin = isAdminProfile(
                customerId, sub, item["email"]?.s(), item[CustomerProfileRepository.EMAIL_VERIFIED]?.bool() == true, appConfig
            )
        )
    }

    /**
     * Whether a token with this azp was issued to the admin panel. Its
     * account is the admin panel's own (accounts resolve per app), which
     * runs on any platform key.
     */
    fun isAdminPanelToken(azp: String?): Boolean = appConfig.clientAppForAzp(azp) == AppConfig.CLIENT_ADMIN_PANEL

    /** Forgets the cached identity of [sub] on [client]: this process just changed that profile. */
    fun forgetIdentity(sub: String, client: String) = authCache.invalidate(sub, client)

    /**
     * Whether customer classes are in force (PAYGO_ENABLED). Off, every
     * customer is unclassified (BYOK) to the apps and to every check, and
     * sign-ups get no class.
     */
    val paygoEnabled: Boolean get() = accounts.paygoEnabled

    /** The class and tier of [customerId], through [CustomerAccountCache]. */
    suspend fun accountOf(customerId: String): CustomerAccount = accounts.accountOf(customerId)

    /** Forgets the cached class and tier of [customerId]: this process just changed them. */
    fun forgetAccount(customerId: String) = accounts.forget(customerId)

    /**
     * Get customerId from sub claim (for JWT authentication)
     * Queries by sub only (partition key) - does not require client
     * @param sub Auth0 subject claim from JWT
     * @return customerId if profile exists, null otherwise
     */
    suspend fun getCustomerIdBySub(sub: String): String? {
        val profile = customerProfileRepository.queryCustomerProfileBySub(sub)
        return profile?.get("customerId")?.s()
    }

    /**
     * The (sub, client) profile, created on first sign-in. The email and admin
     * status come from Auth0 alone: [userInfo] reads the caller's /userinfo,
     * and is asked for a new profile, for one whose email isn't yet a verified
     * one, and at every admin-panel sign-in (it then replaces the row's email,
     * name and picture with Auth0's, so an address changed or removed in Auth0
     * stops being admin). [displayName] is the request's display name, used
     * for a new profile only when Auth0 gives none; the picture comes from
     * Auth0 alone, so a request can't put a URL of its choosing in front of
     * other people (a token without `openid` gets no /userinfo answer), and a
     * stored one Auth0 didn't give (an older app sent it) is removed. An
     * admin-panel account needs Auth0 to answer with a verified email on the
     * admin domain, else [ForbiddenException] ADMIN_ACCOUNT_REQUIRED: a new
     * one is not written, an existing one keeps what Auth0 said.
     */
    suspend fun onboardCustomer(
        sub: String,
        client: String,
        displayName: String?,
        authHeader: String? = null,
        userInfo: suspend () -> Auth0UserInfo? = { null },
    ): com.genflowly.models.CustomerProfile {
        val existingCustomer = customerProfileRepository.getCustomerProfile(sub, client)
        val adminPanel = client == AppConfig.CLIENT_ADMIN_PANEL
        val alreadyVerified = existingCustomer?.get(CustomerProfileRepository.EMAIL_VERIFIED)?.bool() == true
        val info = if (alreadyVerified && !adminPanel) null else userInfo()?.takeIf { it.sub == sub }
        val current = (if (existingCustomer != null && info != null) refreshedIdentity(sub, client, existingCustomer, info) else existingCustomer)
            ?.let { withoutRequestPicture(sub, client, it) }

        if (adminPanel) requireAdminDomain(info?.verifiedEmail)

        if (existingCustomer != null && current != null) {
            val existingCustomerId = existingCustomer["customerId"]?.s()
                ?: error("Customer profile exists but missing customerId field")

            logger.info { "User already onboarded with customerId=$existingCustomerId" }

            customerCredentialsService.ensureCollectionsExistAsync(existingCustomerId, authHeader)

            return com.genflowly.models.CustomerProfile(
                customerId = existingCustomerId,
                sub = sub,
                client = client,
                email = current["email"]?.s(),
                name = current["name"]?.s(),
                picture = current["picture"]?.s(),
                username = existingCustomer["username"]?.s(),
                isDiscoverable = existingCustomer["isDiscoverable"]?.bool() ?: false,
                onboardingCompleted = existingCustomer["onboardingCompleted"]?.bool() ?: true,
                aiDataConsentVersion = existingCustomer["aiDataConsentVersion"]?.n()?.toIntOrNull(),
                aiDataConsentAt = existingCustomer["aiDataConsentAt"]?.s(),
                accountClass = existingCustomer[CustomerProfileRepository.ACCOUNT_CLASS]?.s()?.takeIf { paygoEnabled },
                tier = existingCustomer[CustomerProfileRepository.ACCOUNT_TIER]?.s()?.takeIf { paygoEnabled }
            )
        }

        return handleNewUserOnboarding(
            sub,
            client,
            verifiedEmail = info?.verifiedEmail,
            name = profileName(info?.name) ?: profileName(displayName),
            picture = profilePictureUrl(info?.picture),
            authHeader = authHeader
        )
    }

    private fun requireAdminDomain(verifiedEmail: String?) {
        val domain = adminEmailOf(verifiedEmail)?.substringAfterLast('@', "")
        if (domain.isNullOrEmpty() || domain != appConfig.adminEmailDomain) {
            forbidden(GeneralMessage.ADMIN_ACCOUNT_REQUIRED, "domain" to appConfig.adminEmailDomain)
        }
    }

    /**
     * The row's attributes after writing Auth0's email, name and picture to
     * it, and forgetting its cached identity (its admin status may change).
     * A failed write keeps the row as it was; the next sign-in tries again.
     */
    private suspend fun refreshedIdentity(
        sub: String,
        client: String,
        existing: Map<String, AttributeValue>,
        info: Auth0UserInfo,
    ): Map<String, AttributeValue> {
        val name = profileName(info.name)
        val picture = profilePictureUrl(info.picture)
        return try {
            customerProfileRepository.refreshIdentity(sub, client, info.verifiedEmail, name, picture)
            forgetIdentity(sub, client)
            Metrics.count("profile_identity_refresh_total", 1.0, "status" to if (info.verifiedEmail != null) "verified" else "unverified")
            buildMap {
                putAll(existing - listOf("email", CUSTOMER_PROFILE_EMAIL_LOWER_KEY, CustomerProfileRepository.EMAIL_VERIFIED, "picture",
                    CustomerProfileRepository.PICTURE_FROM_USERINFO))
                info.verifiedEmail?.let { put("email", AttributeValue.builder().s(it).build()) }
                name?.let { put("name", AttributeValue.builder().s(it).build()) }
                picture?.let {
                    put("picture", AttributeValue.builder().s(it).build())
                    put(CustomerProfileRepository.PICTURE_FROM_USERINFO, AttributeValue.builder().bool(true).build())
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Metrics.count("profile_identity_refresh_total", 1.0, "status" to "error")
            logger.warn { "Profile identity not refreshed (${e.javaClass.simpleName})" }
            existing
        }
    }

    /**
     * [row] without a picture Auth0 didn't give ([CustomerProfileRepository.PICTURE_FROM_USERINFO]),
     * which is removed from the row too: one an older app sent in its sign-up request. A failed
     * removal is tried again at the next sign-in.
     */
    private suspend fun withoutRequestPicture(
        sub: String,
        client: String,
        row: Map<String, AttributeValue>,
    ): Map<String, AttributeValue> {
        if (row["picture"] == null || row[CustomerProfileRepository.PICTURE_FROM_USERINFO]?.bool() == true) return row
        try {
            if (customerProfileRepository.removePictureNotFromUserinfo(sub, client)) {
                Metrics.count("profile_request_picture_removed_total", 1.0)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn { "Profile picture not removed (${e.javaClass.simpleName})" }
        }
        return row - "picture"
    }

    private suspend fun handleNewUserOnboarding(
        sub: String,
        client: String,
        verifiedEmail: String?,
        name: String?,
        picture: String?,
        authHeader: String?
    ): com.genflowly.models.CustomerProfile {
        val newCustomerId = generateCustomerId()
        val accountClass = AccountClass.PAYGO.takeIf { paygoEnabled }
        val tier = newAccountTier(client).takeIf { paygoEnabled }
        val generatedUsername = customerProfileRepository.onboardCustomer(
            sub,
            client,
            newCustomerId,
            verifiedEmail,
            name,
            picture,
            accountClass,
            tier
        )
        forgetIdentity(sub, client)

        // Initialize API key entries for all vendors as INVALID (false)
        customerCredentialsService.initCustomerApiKeys(newCustomerId)

        // Note: no per-customer default instruction or graph is seeded here.
        // The global SYSTEM/PUBLIC instruction and the System-published default
        // graph (both managed via the admin panel) serve as the defaults for
        // all customers; a customer's first edit forks them a private copy.

        logger.info { "New user onboarded with customerId=$newCustomerId" }

        customerCredentialsService.ensureCollectionsExistAsync(newCustomerId, authHeader)

        return com.genflowly.models.CustomerProfile(
            customerId = newCustomerId,
            sub = sub,
            client = client,
            email = verifiedEmail,
            name = name,
            picture = picture,
            username = generatedUsername,
            isDiscoverable = false,
            onboardingCompleted = false,
            accountClass = accountClass?.name,
            tier = tier?.name
        )
    }

    /**
     * With PAYGO on, a new sign-up runs on the platform's keys under the
     * FREE caps. An admin-panel account runs the panel's own generations,
     * which are the platform's to pay for, so it is never capped. With PAYGO
     * off a sign-up gets no class: BYOK, like every customer before classes.
     */
    private fun newAccountTier(client: String): AccountTier =
        if (client == AppConfig.CLIENT_ADMIN_PANEL) AccountTier.PAID else AccountTier.FREE

    /**
     * The full bootstrap state the web app needs: preferences, key statuses,
     * instructions and config statuses. Independent reads run concurrently; the
     * AI persona backfill is fired and forgotten. Instructions that can't be
     * answered at once don't stop a sign-in: they are null, and the app asks
     * for its list, which says why.
     */
    suspend fun bootstrap(customerProfile: com.genflowly.models.CustomerProfile, client: String): OnboardCustomerResponse {
        // Fetch additional details — independent reads keyed only by
        // customerId, so run them concurrently
        return coroutineScope {
            val aiConfigPreferences = async { getAIConfigPreferences(customerProfile.customerId) }
            val aiVendorAPIKeyStatusList = async { customerCredentialsService.getAIVendorAPIKeyStatusList(customerProfile.customerId) }
            val vectorDBConfigStatusList = async {
                try {
                    customerCredentialsService.getCustomerVectorDBConfigStatusList(customerProfile.customerId)
                } catch (e: SdkException) {
                    logger.error(e) { "Signing in ${customerProfile.customerId} without the state of the vector database" }
                    null
                }
            }
            val customerInstructions = async {
                try {
                    instructionService.getLatestCustomerInstructions(customerProfile.customerId)
                } catch (e: RefusedException) {
                    logger.warn { "Signing in without the instructions: ${e.serverMessage.name}" }
                    null
                }
            }
            val cacheVersions = async { cacheVersionService.getCacheVersions(customerProfile.customerId) }
            val usage = paygoCaps?.takeIf { paygoEnabled }?.let { caps ->
                async {
                    caps.usageFor(
                        customerProfile.customerId,
                        CustomerAccount.fromStored(customerProfile.accountClass, customerProfile.tier)
                    )
                }
            }

            val aiDataConsentRequired = client != AppConfig.CLIENT_ADMIN_PANEL &&
                !isCurrentAiDataConsent(customerProfile.aiDataConsentVersion)

            // Fire and forget backfill missing categories/icons using AI. It sends
            // instruction text to the customer's provider, so it waits for consent.
            if (!aiDataConsentRequired) {
                instructionService.backfillInstructionsAsync(customerProfile.customerId, customerInstructions.await().orEmpty())
            }

            OnboardCustomerResponse(
                customerId = customerProfile.customerId,
                aiConfigPreferences = aiConfigPreferences.await() ?: AIConfigPreferences(),
                aiVendorAPIKeyStatusList = aiVendorAPIKeyStatusList.await(),
                customerName = customerProfile.name ?: "User",
                customerPicture = customerProfile.picture,
                customerInstructions = customerInstructions.await(),
                vectorDBConfigStatusList = vectorDBConfigStatusList.await(),
                onboardingCompleted = customerProfile.onboardingCompleted,
                aiDataConsentRequired = aiDataConsentRequired,
                aiDataConsentAt = customerProfile.aiDataConsentAt,
                cacheVersions = cacheVersions.await(),
                accountClass = customerProfile.accountClass,
                tier = customerProfile.tier,
                usage = usage?.await()
            )
        }
    }

    // ─── Profile settings & search (thin delegations for the API layer) ───────

    suspend fun getProfile(sub: String, client: String) =
        customerProfileRepository.getCustomerProfile(sub, client)

    suspend fun updateUsername(sub: String, client: String, customerId: String, oldUsername: String?, newUsername: String) =
        customerProfileRepository.updateUsername(sub, client, customerId, oldUsername, newUsername)
            .also { forgetIdentity(sub, client) }

    suspend fun updateDiscoverability(sub: String, client: String, isDiscoverable: Boolean) =
        customerProfileRepository.updateDiscoverability(sub, client, isDiscoverable)
            .also { forgetIdentity(sub, client) }

    suspend fun completeOnboarding(sub: String, client: String) =
        customerProfileRepository.markOnboardingCompleted(sub, client)
            .also { forgetIdentity(sub, client) }

    /** Records agreement to the current consent version and returns when, ISO-8601 UTC. */
    suspend fun acceptAiDataConsent(sub: String, client: String): String {
        val acceptedAt = Instant.now().toString()
        customerProfileRepository.recordAiDataConsent(sub, client, CURRENT_AI_DATA_CONSENT_VERSION, acceptedAt)
        forgetIdentity(sub, client)
        return acceptedAt
    }

    /**
     * Whether a request on this Auth0 token may send the customer's content to
     * third-party services. Only the customer app shows the consent screen, so
     * the admin panel, and an identity with no customer-app account, aren't held to it.
     */
    suspend fun hasAiDataConsent(sub: String, azp: String?): Boolean {
        if (appConfig.clientAppForAzp(azp) == AppConfig.CLIENT_ADMIN_PANEL) return true
        val consent = customerProfileRepository.getAiDataConsent(sub, AppConfig.CLIENT_REACT_APP) ?: return true
        return isCurrentAiDataConsent(consent["aiDataConsentVersion"]?.n()?.toIntOrNull())
    }

    private fun isCurrentAiDataConsent(version: Int?): Boolean =
        version != null && version >= CURRENT_AI_DATA_CONSENT_VERSION

    suspend fun searchByUsername(usernamePrefix: String, excludeCustomerIds: Set<String> = emptySet()) =
        customerProfileRepository.searchByUsername(usernamePrefix, excludeCustomerIds)

    suspend fun getProfileByCustomerId(customerId: String) =
        customerProfileRepository.getCustomerProfileByCustomerId(customerId)
}
