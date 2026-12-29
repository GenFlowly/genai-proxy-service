package com.genflowly.service

import com.genflowly.models.ShareRole
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.SyncChangeRepository
import com.genflowly.DynamoDBConstants
import com.genflowly.di.AppScope
import com.genflowly.providers.Auth0ManagementClient
import com.genflowly.providers.CustomerDocumentsPurger
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.S3Provider
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.messages.AccountMessage
import com.genflowly.repository.PurgeJobType
import com.genflowly.service.AccountDeletionService.Companion.FINAL_SWEEP_DELAY
import com.genflowly.service.AccountDeletionService.Companion.STAGE_CONTENT
import com.genflowly.service.AccountDeletionService.Companion.STAGE_DISCONNECTED
import com.genflowly.service.AccountDeletionService.Companion.STAGE_FILES
import com.genflowly.service.AccountDeletionService.Companion.STAGE_LOGIN
import com.genflowly.service.AccountDeletionService.Companion.STAGE_CREDENTIALS
import com.genflowly.service.AccountDeletionService.Companion.STAGE_VECTORS
import com.genflowly.service.AccountDeletionService.Companion.STEP_CREDENTIALS
import com.genflowly.service.AccountDeletionService.Companion.STEP_FILES
import com.genflowly.service.AccountDeletionService.Companion.STEP_LOGIN
import com.genflowly.service.PurgeEscalation.Companion.LOGIN_NOT_DELETED
import com.genflowly.service.PurgeEscalation.Companion.VECTORS_UNREACHABLE
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.MockKMatcherScope
import io.mockk.coVerifyOrder
import io.mockk.every
import io.mockk.mockk
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Self-service account deletion. Pinned here: the login is cut off before
 * the request returns; everything that needs no vector DB goes before the
 * vectors, and the vectors before the vector DB's credentials, so an
 * unreachable vector DB holds back only those; a resumed job skips finished
 * stages, old stage numbers included; the final sweep repeats the deletes a
 * late reply could undo; and the login survives when it also holds another
 * account.
 */
class AccountDeletionServiceTest {

    private val jobs = mockk<PurgeJobRepository>(relaxed = true)
    private val purge = mockk<PurgeRepository>(relaxed = true)
    private val conversations = mockk<ConversationRepository> { coEvery { isAnotherAccounts(any(), any()) } returns false }
    private val profiles = mockk<CustomerProfileRepository>()
    private val s3 = mockk<S3Provider>()
    private val documents = mockk<CustomerDocumentsPurger>()
    private val retrieval = mockk<RetrievalServerClient>()
    private val auth0 = mockk<Auth0ManagementClient>()
    private var now: Instant = Instant.parse("2026-11-05T12:00:00Z")
    private val runner = PurgeJobRunner(jobs) { now }
    private val versions = mockk<com.genflowly.repository.EntityVersionRepository>(relaxed = true)
    private val support = mockk<com.genflowly.providers.SnsNotifier>(relaxed = true)
    private val escalation = PurgeEscalation(jobs, support, Duration.ofDays(7)) { now }
    private val service = AccountDeletionService(
        jobs, runner, purge, conversations, profiles, s3, documents, retrieval, auth0, AppScope(), versions, escalation = escalation,
    ) { now }
    private val worker = PurgeJobWorker(jobs, runner, mapOf(PurgeJobType.ACCOUNT to service), AppScope()) { now }

    init {
        coEvery { profiles.getCustomerProfileByCustomerId("CU1") } returns profile("REACT_APP")
        coEvery { purge.ownedConversationIds("CU1") } returns listOf("C1", "C2")
        coEvery { purge.instructionIdsByCreator("CU1") } returns emptySet()
        coEvery { purge.ownedGraphIds("CU1") } returns setOf("G1")
        coEvery { purge.ownedNodeIds("CU1") } returns setOf("N1")
        coEvery { purge.systemNodeConfigs() } returns emptyList()
        coEvery { purge.customerIdsForSub("auth0|u1") } returns emptyList()
        coEvery { retrieval.deleteCustomerVectors("CU1") } returns 12
        every { s3.isConfigured } returns true
        coEvery { s3.listKeys("customers/CU1/") } returns listOf("customers/CU1/a.png")
        coEvery { s3.deleteObjects(any()) } returns emptyList()
        coEvery { s3.deleteAllVersions(any(), any()) } returns 0
        every { auth0.isConfigured } returns true
        every { documents.isConfigured } returns true
        coEvery { documents.purgeCustomer("CU1") } returns 2
        coEvery { auth0.deleteUser("auth0|u1") } returns Auth0ManagementClient.DeleteResult.DELETED
    }

    private fun profile(client: String) = mapOf(
        DynamoDBConstants.SUB_PARTITION_KEY to AttributeValue.builder().s("auth0|u1").build(),
        DynamoDBConstants.CLIENT_SORT_KEY to AttributeValue.builder().s(client).build(),
        DynamoDBConstants.USERNAME_KEY to AttributeValue.builder().s("alex-abc123").build(),
        DynamoDBConstants.CUSTOMER_ID_KEY to AttributeValue.builder().s("CU1").build(),
    )

    private fun MockKMatcherScope.account(): PurgeJob = match { it.jobKey == "ACCOUNT#CU1" }

    private fun job(stage: Int, requestedAt: Instant = now, attempts: Int = 1, steps: Set<String> = emptySet(), waived: Boolean = false) = PurgeJob(
        type = PurgeJobType.ACCOUNT, customerId = "CU1", sub = "auth0|u1", client = "REACT_APP", username = "alex-abc123",
        requestedAt = requestedAt, stage = stage, attempts = attempts, dueAt = "2026-11-05T11:00:00Z", steps = steps,
        vectorsWaived = waived,
    )

    private val allSteps = setOf(STEP_FILES, STEP_LOGIN, STEP_CREDENTIALS)

    @Test
    fun `a request cuts the login off before it returns, then deletes the rest in the background`() = runTest {
        coEvery { jobs.createIfAbsent(any(), any()) } returns true
        coEvery { jobs.get(PurgeJobType.ACCOUNT, "CU1") } returns job(stage = 0)

        service.requestDeletion("CU1")

        coVerifyOrder {
            jobs.createIfAbsent(match { it.sub == "auth0|u1" && it.username == "alex-abc123" }, now.plus(PurgeJobRunner.LEASE))
            purge.deleteDeveloperApiKeys("CU1")
            purge.deleteProfile("auth0|u1", "REACT_APP", "CU1")
            purge.deleteUsername("alex-abc123", "CU1")
            jobs.recordStage(account(), STAGE_DISCONNECTED, any())
        }
        coVerify(timeout = 5_000) { auth0.deleteUser("auth0|u1") }
        coVerify(timeout = 5_000) { jobs.reschedule(account(), now.plus(FINAL_SWEEP_DELAY)) }
    }

    @Test
    fun `asking again repeats the disconnect but starts no second run`() = runTest {
        coEvery { jobs.createIfAbsent(any(), any()) } returns false
        coEvery { jobs.get(PurgeJobType.ACCOUNT, "CU1") } returns job(stage = STAGE_CONTENT)

        service.requestDeletion("CU1")

        coVerify { purge.deleteProfile("auth0|u1", "REACT_APP", "CU1") }
        coVerify { jobs.recordStage(account(), STAGE_CONTENT, any()) }
        coVerify(exactly = 0) { retrieval.deleteCustomerVectors(any()) }
    }

    @Test
    fun `a failed disconnect makes the job due at once and fails the request`() = runTest {
        coEvery { jobs.createIfAbsent(any(), any()) } returns true
        coEvery { jobs.get(PurgeJobType.ACCOUNT, "CU1") } returns job(stage = 0)
        coEvery { purge.deleteProfile(any(), any(), any()) } throws IllegalStateException("throttled")

        assertFailsWith<IllegalStateException> { service.requestDeletion("CU1") }

        coVerify { jobs.reschedule(account(), now) }
    }

    @Test
    fun `admin-panel accounts are refused`() = runTest {
        coEvery { profiles.getCustomerProfileByCustomerId("CU1") } returns profile("ADMIN_PANEL")

        assertFailsWith<AccountDeletionRefusedException> { service.requestDeletion("CU1") }

        coVerify(exactly = 0) { jobs.createIfAbsent(any(), any()) }
    }

    @Test
    fun `ids that could widen a file prefix are refused`() = runTest {
        for (bad in listOf("", "CU/1", "CU 1", "System", "public", "a*", "x".repeat(65))) {
            assertFalse(AccountDeletionService.isDeletableCustomerId(bad), bad)
            assertFailsWith<IllegalArgumentException> { service.requestDeletion(bad) }
        }
        assertTrue(AccountDeletionService.isDeletableCustomerId("CU20EA760EBA18"))
        coVerify(exactly = 0) { jobs.createIfAbsent(any(), any()) }
    }

    @Test
    fun `content, files, the login and every other credential go before the vectors, and the vector DB's own row after them`() = runTest {
        val outcome = service.run(job(stage = STAGE_DISCONNECTED))

        assertEquals(PurgeOutcome.WaitUntil(now.plus(FINAL_SWEEP_DELAY)), outcome)
        coVerifyOrder {
            purge.deleteConversation("CU1", "C1")
            purge.deleteConversation("CU1", "C2")
            purge.deleteSharesWith("CU1")
            purge.deleteGraph("G1")
            purge.deleteNode("N1")
            purge.deleteProviderStats("CU1")
            purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_NOTES_TABLE, DynamoDBConstants.NOTE_KEY)
            purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_MEMORY_TABLE, DynamoDBConstants.MEMORY_ID_KEY)
            purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_AGENT_USAGE_TABLE, DynamoDBConstants.GRAPH_ID_KEY)
            purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_HELPERS_TABLE, DynamoDBConstants.HELPER_ID_KEY)
            purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_DEVICES_TABLE, DynamoDBConstants.DEVICE_ID_KEY)
            jobs.recordStage(account(), STAGE_CONTENT, any())
            s3.deleteObjects(listOf("customers/CU1/a.png"))
            s3.deleteAllVersions("customers/CU1/", any())
            documents.purgeCustomer("CU1")
            jobs.recordStep(account(), STEP_FILES)
            auth0.deleteUser("auth0|u1")
            jobs.recordStep(account(), STEP_LOGIN)
            purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_API_KEY_TABLE, DynamoDBConstants.AI_VENDOR_KEY)
            purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE, DynamoDBConstants.TOOL_TYPE_KEY)
            purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_EMBEDDING_MODELS_TABLE, DynamoDBConstants.VENDOR_KEY)
            jobs.recordStep(account(), STEP_CREDENTIALS)
            retrieval.deleteCustomerVectors("CU1")
            jobs.recordStage(account(), STAGE_VECTORS, any())
            purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE, null)
            jobs.recordStage(account(), STAGE_CREDENTIALS, any())
            jobs.recordStage(account(), STAGE_FILES, any())
            jobs.recordStage(account(), STAGE_LOGIN, any())
        }
        coVerify(exactly = 1) { s3.deleteObjects(any()) }
        coVerify(exactly = 1) { auth0.deleteUser(any()) }
    }

    @Test
    fun `until the vectors are gone the recorded stage stays at content, so older code resuming the job still deletes them`() = runTest {
        coEvery { retrieval.deleteCustomerVectors("CU1") } throws IllegalStateException("Vector purge failed: 500")

        assertFailsWith<IllegalStateException> { service.run(job(stage = STAGE_DISCONNECTED)) }

        coVerify { jobs.recordStage(account(), STAGE_CONTENT, any()) }
        for (stage in listOf(STAGE_VECTORS, STAGE_CREDENTIALS, STAGE_FILES, STAGE_LOGIN)) {
            coVerify(exactly = 0) { jobs.recordStage(account(), stage, any()) }
        }
        coVerify { jobs.recordStep(account(), STEP_FILES) }
        coVerify { jobs.recordStep(account(), STEP_CREDENTIALS) }
    }

    @Test
    fun `a PAYGO customer's platform cluster gets the customer back after the vectors, before the row goes`() = runTest {
        val assignments = mockk<com.genflowly.repository.PlatformVectorDbAssignmentRepository>()
        coEvery { assignments.release("CU1") } returns "SAKcluster000001"
        val withAssignments = AccountDeletionService(
            jobs, runner, purge, conversations, profiles, s3, documents, retrieval, auth0, AppScope(), versions, vectorDbAssignments = assignments,
        ) { now }

        withAssignments.run(job(stage = STAGE_DISCONNECTED))

        coVerifyOrder {
            retrieval.deleteCustomerVectors("CU1")
            jobs.recordStage(account(), STAGE_VECTORS, any())
            assignments.release("CU1")
            purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE, null)
        }
    }

    @Test
    fun `a resumed job skips the stages and steps it finished`() = runTest {
        service.run(job(stage = STAGE_CONTENT, steps = setOf(STEP_FILES, STEP_LOGIN)))

        coVerify(exactly = 0) { purge.deleteConversation(any(), any()) }
        coVerify(exactly = 0) { s3.deleteObjects(any()) }
        coVerify(exactly = 0) { auth0.deleteUser(any()) }
        coVerify { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_API_KEY_TABLE, DynamoDBConstants.AI_VENDOR_KEY) }
        coVerify { retrieval.deleteCustomerVectors("CU1") }
        coVerify { jobs.recordStage(account(), STAGE_LOGIN, any()) }
    }

    @Test
    fun `a job recorded before the files moved ahead of the vectors, or by the build in between, resumes where it has done no less`() = runTest {
        service.run(job(stage = STAGE_VECTORS))
        coVerify(exactly = 0) { purge.deleteConversation(any(), any()) }
        coVerify(exactly = 0) { retrieval.deleteCustomerVectors(any()) }
        coVerify(exactly = 1) { s3.deleteObjects(any()) }
        coVerify(exactly = 1) { auth0.deleteUser("auth0|u1") }

        service.run(job(stage = 9))
        coVerify(exactly = 1) { s3.deleteObjects(any()) }
        coVerify(exactly = 1) { auth0.deleteUser("auth0|u1") }
        coVerify(exactly = 1) { retrieval.deleteCustomerVectors("CU1") }

        val outcome = service.run(job(stage = 11))
        assertEquals(PurgeOutcome.WaitUntil(now.plus(FINAL_SWEEP_DELAY)), outcome)
        coVerify(exactly = 1) { retrieval.deleteCustomerVectors("CU1") }

        assertEquals(STAGE_CONTENT to setOf(STEP_FILES), AccountDeletionService.resume(job(stage = 7)))
        assertEquals(STAGE_VECTORS to allSteps, AccountDeletionService.resume(job(stage = 10)))
    }

    @Test
    fun `the final sweep repeats content, credentials and files, then finishes`() = runTest {
        val outcome = service.run(job(stage = STAGE_LOGIN, requestedAt = now.minus(Duration.ofMinutes(16)), steps = allSteps))

        assertEquals(PurgeOutcome.Done, outcome)
        coVerify { purge.deleteConversation("CU1", "C1") }
        coVerify { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE, DynamoDBConstants.TOOL_TYPE_KEY) }
        coVerify { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE, null) }
        coVerify { s3.deleteObjects(listOf("customers/CU1/a.png")) }
        coVerify(exactly = 0) { retrieval.deleteCustomerVectors(any()) }
        coVerify(exactly = 0) { auth0.deleteUser(any()) }
    }

    @Test
    fun `an unreachable vector DB holds back only its own row, and files, the login and every other credential still go (F-25)`() = runTest {
        coEvery { retrieval.deleteCustomerVectors("CU1") } throws IllegalStateException("Vector purge failed: 500")

        assertFailsWith<IllegalStateException> { service.run(job(stage = STAGE_DISCONNECTED)) }

        coVerify { s3.deleteObjects(listOf("customers/CU1/a.png")) }
        coVerify { s3.deleteAllVersions("customers/CU1/", any()) }
        coVerify { documents.purgeCustomer("CU1") }
        coVerify { auth0.deleteUser("auth0|u1") }
        coVerify { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_API_KEY_TABLE, DynamoDBConstants.AI_VENDOR_KEY) }
        coVerify { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE, DynamoDBConstants.TOOL_TYPE_KEY) }
        coVerify(exactly = 0) { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE, null) }
        coVerify(exactly = 0) { jobs.recordStage(account(), STAGE_VECTORS, any()) }
        coVerify(exactly = 0) { jobs.addWarningOnce(any(), any()) }
        coVerify(exactly = 0) { support.notifySupport(any(), any()) }
    }

    @Test
    fun `a vector DB still unreachable after the escalation period flags the job and tells support once, by ids only (F-25)`() = runTest {
        coEvery { retrieval.deleteCustomerVectors("CU1") } throws IllegalStateException("Vector purge failed: 500 at https://in03-secret.example")
        coEvery { jobs.addWarningOnce(account(), VECTORS_UNREACHABLE) } returnsMany listOf(true, false)
        val stuck = job(stage = STAGE_CONTENT, requestedAt = now.minus(Duration.ofDays(7)), steps = allSteps)

        assertFailsWith<IllegalStateException> { service.run(stuck) }
        assertFailsWith<IllegalStateException> { service.run(stuck) }

        val message = io.mockk.slot<String>()
        coVerify(exactly = 1) { support.notifySupport(any(), capture(message)) }
        assertTrue("Customer: CU1" in message.captured && "Job: ACCOUNT#CU1" in message.captured)
        assertFalse("in03-secret" in message.captured || "alex-abc123" in message.captured || "auth0|u1" in message.captured)
        assertFalse("already gone" in message.captured)
        coVerify(exactly = 0) { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE, null) }

        coEvery { retrieval.deleteCustomerVectors("CU1") } returns 3
        service.run(stuck)
        coVerify { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE, null) }
        coVerify { jobs.recordStage(account(), STAGE_LOGIN, any()) }
    }

    @Test
    fun `when support can't be told, the flag comes off so the next attempt tries again (F-25)`() = runTest {
        coEvery { retrieval.deleteCustomerVectors("CU1") } throws IllegalStateException("Vector purge failed: 500")
        coEvery { jobs.addWarningOnce(account(), VECTORS_UNREACHABLE) } returns true
        coEvery { support.notifySupport(any(), any()) } throws IllegalStateException("SNS throttled")

        assertFailsWith<IllegalStateException> { service.run(job(stage = STAGE_CONTENT, requestedAt = now.minus(Duration.ofDays(8)), steps = allSteps)) }

        coVerify { jobs.removeWarning(account(), VECTORS_UNREACHABLE) }
    }

    @Test
    fun `an Auth0 login the management API refuses holds back nothing else, and the job keeps retrying it (F-25)`() = runTest {
        coEvery { auth0.deleteUser("auth0|u1") } throws IllegalStateException("Auth0 user deletion failed: 429 Too Many Requests")

        val e = assertFailsWith<IllegalStateException> { service.run(job(stage = STAGE_DISCONNECTED)) }

        assertTrue("429" in e.message.orEmpty())
        coVerify { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_API_KEY_TABLE, DynamoDBConstants.AI_VENDOR_KEY) }
        coVerify { retrieval.deleteCustomerVectors("CU1") }
        coVerify { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE, null) }
        coVerify { jobs.recordStage(account(), STAGE_FILES, any()) }
        coVerify(exactly = 0) { jobs.recordStep(account(), STEP_LOGIN) }
        coVerify(exactly = 0) { jobs.recordStage(account(), STAGE_LOGIN, any()) }
        coVerify(exactly = 0) { support.notifySupport(any(), any()) }

        coEvery { auth0.deleteUser("auth0|u1") } returns Auth0ManagementClient.DeleteResult.DELETED
        service.run(job(stage = STAGE_FILES, steps = setOf(STEP_FILES, STEP_CREDENTIALS)))
        coVerify { jobs.recordStage(account(), STAGE_LOGIN, any()) }
    }

    @Test
    fun `a login still refused after the escalation period tells support once, and late writes are still swept (F-25)`() = runTest {
        coEvery { auth0.deleteUser("auth0|u1") } throws IllegalStateException("Auth0 Management API token request failed: 401 Unauthorized")
        coEvery { jobs.addWarningOnce(account(), LOGIN_NOT_DELETED) } returnsMany listOf(true, false)
        val stuck = job(stage = STAGE_FILES, requestedAt = now.minus(Duration.ofDays(7)), steps = setOf(STEP_FILES, STEP_CREDENTIALS))

        assertFailsWith<IllegalStateException> { service.run(stuck) }
        assertFailsWith<IllegalStateException> { service.run(stuck) }

        val message = io.mockk.slot<String>()
        coVerify(exactly = 1) { support.notifySupport(any(), capture(message)) }
        assertTrue("Customer: CU1" in message.captured && "Auth0" in message.captured)
        assertFalse("auth0|u1" in message.captured || "401" in message.captured)
        coVerify(exactly = 2) { purge.deleteConversation("CU1", "C1") }
    }

    @Test
    fun `vectors an admin waived are skipped with a warning, and the job finishes the rest (F-25)`() = runTest {
        coEvery { retrieval.deleteCustomerVectors("CU1") } throws IllegalStateException("cluster gone")

        service.run(job(stage = STAGE_CONTENT, steps = allSteps, waived = true))

        coVerify(exactly = 0) { retrieval.deleteCustomerVectors(any()) }
        coVerify { jobs.addWarning(account(), AccountDeletionService.VECTORS_WAIVED) }
        coVerify { purge.deleteCustomerPartition("CU1", DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE, null) }
        coVerify { jobs.recordStage(account(), STAGE_LOGIN, any()) }
    }

    @Test
    fun `the files' noncurrent versions go with them (F-25)`() = runTest {
        service.run(job(stage = STAGE_CONTENT))
        coVerifyOrder {
            s3.deleteObjects(listOf("customers/CU1/a.png"))
            s3.deleteAllVersions("customers/CU1/", any())
        }
    }

    @Test
    fun `without the version permissions the job says so and the files stage still completes (F-25)`() = runTest {
        coEvery { s3.deleteAllVersions(any(), any()) } throws
            software.amazon.awssdk.services.s3.model.S3Exception.builder().statusCode(403).message("Access Denied").build()

        service.run(job(stage = STAGE_CONTENT))

        coVerify { jobs.addWarning(account(), match { it.startsWith("file_versions_kept") }) }
        coVerify { jobs.recordStep(account(), STEP_FILES) }
    }

    @Test
    fun `a request answers that the login stays when Auth0 management isn't configured, and the job records it (F-25)`() = runTest {
        every { auth0.isConfigured } returns false
        coEvery { jobs.createIfAbsent(any(), any()) } returns false
        coEvery { jobs.get(PurgeJobType.ACCOUNT, "CU1") } returns job(stage = STAGE_DISCONNECTED)

        assertEquals<Any>(listOf(AccountMessage.ACCOUNT_LOGIN_NOT_DELETED), service.requestDeletion("CU1"))
        coVerify { jobs.addWarning(account(), match { it.startsWith("auth0_not_configured") }) }

        every { auth0.isConfigured } returns true
        assertEquals<Any>(emptyList<AccountMessage>(), service.requestDeletion("CU1"))
    }

    @Test
    fun `files S3 refuses to delete fail the stage`() = runTest {
        coEvery { s3.deleteObjects(any()) } returns listOf("customers/CU1/a.png")

        assertFailsWith<IllegalStateException> { service.run(job(stage = STAGE_CONTENT)) }

        coVerify(exactly = 0) { auth0.deleteUser(any()) }
    }

    @Test
    fun `the login is kept when it also holds another account`() = runTest {
        coEvery { purge.customerIdsForSub("auth0|u1") } returns listOf("CU2")

        service.run(job(stage = STAGE_FILES, steps = setOf(STEP_FILES, STEP_CREDENTIALS)))

        coVerify(exactly = 0) { auth0.deleteUser(any()) }
        coVerify { jobs.addWarning(account(), match { it.startsWith("auth0_user_kept") }) }
    }

    @Test
    fun `without Auth0 management credentials the login is kept with a warning`() = runTest {
        coEvery { auth0.deleteUser("auth0|u1") } returns Auth0ManagementClient.DeleteResult.NOT_CONFIGURED

        service.run(job(stage = STAGE_FILES, steps = setOf(STEP_FILES, STEP_CREDENTIALS)))

        coVerify { jobs.addWarning(account(), match { it.startsWith("auth0_not_configured") }) }
        coVerify { jobs.recordStage(account(), STAGE_LOGIN, any()) }
    }

    @Test
    fun `reports on what the account owned lose their excerpt and title, those on what it keeps don't (F-24)`() = runTest {
        coEvery { purge.instructionIdsByCreator("CU1") } returns setOf("I-1", "I-2")
        coEvery { purge.systemNodeConfigs() } returns listOf("""{"instruction_id":"I-1"}""")
        coEvery { purge.partIdsByCreator("CU1") } returns setOf("P-1")

        service.run(job(stage = STAGE_DISCONNECTED))

        for (item in listOf("C1", "C2", "I-2", "P-1")) coVerify { purge.scrubReportsOn(item) }
        coVerify(exactly = 0) { purge.scrubReportsOn("I-1") }
    }

    @Test
    fun `reports the account filed lose what it wrote in them (F-24)`() = runTest {
        service.run(job(stage = STAGE_DISCONNECTED))

        coVerify(exactly = 1) { purge.scrubReportsBy("CU1") }
    }

    @Test
    fun `reports about what the account owned lose its username and the admin's note too (F-24)`() = runTest {
        service.run(job(stage = STAGE_DISCONNECTED))

        coVerify(exactly = 1) { purge.scrubReportsAbout("CU1") }
    }

    @Test
    fun `instructions that System agents use are kept`() = runTest {
        coEvery { purge.instructionIdsByCreator("CU1") } returns setOf("I-1", "I-2", "I-3")
        coEvery { purge.systemNodeConfigs() } returns listOf(
            """{"instruction_id":"I-1","tools":[{"subagents":[{"harness_instruction_id":"I-2"}]}]}""",
            "not json"
        )

        service.run(job(stage = STAGE_DISCONNECTED))

        coVerify { purge.deleteInstruction("I-3") }
        coVerify(exactly = 0) { purge.deleteInstruction("I-1") }
        coVerify(exactly = 0) { purge.deleteInstruction("I-2") }
        coVerify { jobs.addWarning(account(), "instructions_kept: 2 instruction(s) are used by System agents") }
        // Every other version and draft goes; a kept instruction keeps its history.
        coVerify { versions.deleteAllOf("CU1", setOf("INSTRUCTION#I-1", "INSTRUCTION#I-2")) }
    }

    @Test
    fun `parts go with the account, except the ones System instructions place`() = runTest {
        coEvery { purge.instructionIdsByCreator("CU1") } returns setOf("I-1", "I-2")
        coEvery { purge.systemNodeConfigs() } returns listOf("""{"instruction_id":"I-1"}""")
        coEvery { purge.partIdsByCreator("CU1") } returns setOf("P-1", "P-2", "P-3")
        coEvery { purge.instructionBlocksByCreator(DynamoDBConstants.SYSTEM_GRAPH_OWNER) } returns listOf(
            """[{"type":"text","text":"Hi"},{"type":"part","partId":"P-1","version":null}]""", "not json",
        )
        coEvery { purge.instructionBlocksOf("I-1") } returns listOf("""[{"type":"part","partId":"P-2","version":2}]""")

        service.run(job(stage = STAGE_DISCONNECTED))

        coVerify { purge.deletePart("P-3") }
        coVerify(exactly = 0) { purge.deletePart("P-1") }
        coVerify(exactly = 0) { purge.deletePart("P-2") }
        coVerify { purge.deleteInstruction("I-2") }
        coVerify { jobs.addWarning(account(), "parts_kept: 2 part(s) are used by System instructions") }
        coVerify { versions.deleteAllOf("CU1", setOf("INSTRUCTION#I-1", "PART#P-1", "PART#P-2")) }
    }

    @Test
    fun `the sweep claims due jobs and completes those past their final sweep`() = runTest {
        val due = job(stage = STAGE_LOGIN, requestedAt = now.minus(Duration.ofHours(1)))
        coEvery { jobs.dueJobs(now, any(), any()) } returns listOf(due)
        coEvery { jobs.claim(due, any()) } returns due.copy(attempts = 2)

        worker.processDueJobs()

        coVerify { jobs.complete(account(), now) }
    }

    @Test
    fun `a job another instance claimed first is left alone`() = runTest {
        val due = job(stage = STAGE_LOGIN, requestedAt = now.minus(Duration.ofHours(1)))
        coEvery { jobs.dueJobs(now, any(), any()) } returns listOf(due)
        coEvery { jobs.claim(due, any()) } returns null

        worker.processDueJobs()

        coVerify(exactly = 0) { purge.deleteConversation(any(), any()) }
        coVerify(exactly = 0) { jobs.complete(any(), any()) }
    }

    @Test
    fun `a failed attempt records the error and backs off`() = runTest {
        val due = job(stage = STAGE_DISCONNECTED, attempts = 0)
        coEvery { jobs.dueJobs(now, any(), any()) } returns listOf(due)
        coEvery { jobs.claim(due, any()) } returns due.copy(attempts = 2)
        coEvery { purge.ownedConversationIds("CU1") } throws IllegalStateException("throttled")

        worker.processDueJobs()

        coVerify { jobs.recordError(account(), "throttled") }
        coVerify { jobs.reschedule(account(), now.plusSeconds(PurgeJobRunner.retryDelaySeconds(2))) }
        coVerify(exactly = 0) { jobs.complete(any(), any()) }
    }

    @Test
    fun `coding jobs go with the account's chats whoever ran them, and with the account wherever it ran them`() = runTest {
        val audit = mockk<com.genflowly.repository.CodingAuditRepository>(relaxed = true)
        val coding = mockk<com.genflowly.providers.CodingJobsClient>()
        coEvery { coding.deleteConversationJobs("CU1", listOf("C1", "C2")) } returns 3
        coEvery { coding.deleteCustomer("CU1") } returns com.genflowly.providers.CodingDeletion(jobs = 4, runners = 1)
        val withCoding = AccountDeletionService(
            jobs, runner, purge, conversations, profiles, s3, documents, retrieval, auth0, AppScope(), versions, audit, coding,
        ) { now }

        withCoding.run(job(stage = STAGE_DISCONNECTED))

        coVerifyOrder {
            coding.deleteConversationJobs("CU1", listOf("C1", "C2"))
            audit.deleteJobsOfConversation("C1")
            purge.deleteConversation("CU1", "C1")
            audit.deleteJobsOfConversation("C2")
            purge.deleteConversation("CU1", "C2")
            audit.deleteAll("CU1")
            coding.deleteCustomer("CU1")
            jobs.recordStage(account(), STAGE_CONTENT, any())
        }
    }

    @Test
    fun `of another account's conversation only the account's own row goes`() = runTest {
        coEvery { conversations.isAnotherAccounts("CU1", "C2") } returns true
        val audit = mockk<com.genflowly.repository.CodingAuditRepository>(relaxed = true)
        val coding = mockk<com.genflowly.providers.CodingJobsClient>(relaxed = true)
        val withCoding = AccountDeletionService(
            jobs, runner, purge, conversations, profiles, s3, documents, retrieval, auth0, AppScope(), versions, audit, coding,
        ) { now }

        withCoding.run(job(stage = STAGE_DISCONNECTED))

        coVerify { coding.deleteConversationJobs("CU1", listOf("C1")) }
        coVerify { purge.deleteConversation("CU1", "C1") }
        coVerify { purge.deleteConversationRows("CU1", listOf("C2")) }
        coVerify(exactly = 0) { purge.deleteConversation(any(), "C2") }
        coVerify(exactly = 0) { purge.scrubReportsOn("C2") }
        coVerify(exactly = 0) { audit.deleteJobsOfConversation("C2") }
    }

    @Test
    fun `a retrieval server that can't delete the coding jobs fails the content stage, to be retried`() = runTest {
        val coding = mockk<com.genflowly.providers.CodingJobsClient>()
        coEvery { coding.deleteConversationJobs(any(), any()) } returns 0
        coEvery { coding.deleteCustomer("CU1") } throws IllegalStateException("Coding job delete failed: 503 Service Unavailable")
        val withCoding = AccountDeletionService(
            jobs, runner, purge, conversations, profiles, s3, documents, retrieval, auth0, AppScope(), versions, null, coding,
        ) { now }

        assertFailsWith<IllegalStateException> { withCoding.run(job(stage = STAGE_DISCONNECTED)) }

        coVerify(exactly = 0) { jobs.recordStage(account(), STAGE_CONTENT, any()) }
        coVerify(exactly = 0) { retrieval.deleteCustomerVectors(any()) }
    }

    @Test
    fun `the final sweep deletes coding jobs and runners again`() = runTest {
        val coding = mockk<com.genflowly.providers.CodingJobsClient>()
        coEvery { coding.deleteConversationJobs(any(), any()) } returns 0
        coEvery { coding.deleteCustomer("CU1") } returns com.genflowly.providers.CodingDeletion(jobs = 0, runners = 0)
        val withCoding = AccountDeletionService(
            jobs, runner, purge, conversations, profiles, s3, documents, retrieval, auth0, AppScope(), versions, null, coding,
        ) { now }

        assertEquals(PurgeOutcome.Done, withCoding.run(job(stage = STAGE_LOGIN, requestedAt = now.minus(Duration.ofMinutes(16)))))

        coVerify(exactly = 1) { coding.deleteCustomer("CU1") }
    }

    @Test
    fun `instruction references are found at any depth`() {
        val config = Json.parseToJsonElement(
            """{"instruction_id":"A","x":[{"y":{"instruction_id":"B","harness_instruction_id":"C"}},{"instruction_id":""}]}"""
        )
        assertEquals(listOf("A", "B", "C"), AccountDeletionService.instructionRefs(config).sorted())
    }

    @Test
    fun `whoever an instruction or part was shared with hears that it is gone, and the account itself takes no number any more`() = runTest {
        val shares = mockk<ShareRepository>()
        coEvery { shares.getSharesForEntity(any()) } returns listOf("CU-friend" to ShareRole.VIEW)
        val feed = mockk<SyncChangeRepository>(relaxed = true)
        coEvery { purge.instructionIdsByCreator("CU1") } returns setOf("INS-1")
        coEvery { purge.partIdsByCreator("CU1") } returns setOf("PRT-1")
        val telling = AccountDeletionService(
            jobs, runner, purge, conversations, profiles, s3, documents, retrieval, auth0, AppScope(), versions, readers = ItemReaders(shares, null, feed),
        ) { now }

        telling.run(job(stage = STAGE_DISCONNECTED))

        for ((table, id) in listOf("instructions" to "INS-1", "parts" to "PRT-1")) coVerifyOrder {
            feed.tellAgain(listOf("CU-friend"), id)
            if (table == "parts") purge.deletePart(id) else purge.deleteInstruction(id)
            feed.mark(listOf("CU-friend"), table, id, any())
        }
    }
}
