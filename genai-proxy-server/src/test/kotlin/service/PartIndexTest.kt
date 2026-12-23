package com.genflowly.service

import com.genflowly.EmbeddingConstants
import com.genflowly.di.AppScope
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.providers.EncodingServerClient
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PartFollowerRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.Test

/**
 * Parts in the embedding pipeline: the creator's create and commits are
 * pushed on their token, nobody else's; a customer who can't index pushes
 * nothing; deleting a part deletes its vectors.
 */
class PartIndexTest {

    private val owner = "CU1"
    private val editor = "CU2"
    private val prt = "PRT-1"

    private val parts = FakePartStore()
    private val store = FakeVersionStore(onPut = { table, item -> parts.onPut(table, item) })
    private val encoding = mockk<EncodingServerClient>(relaxed = true)
    private val retrieval = mockk<RetrievalServerClient>(relaxed = true)
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true).also {
        coEvery { it.getAIConfigPreferences(any()) } returns null
    }
    private val followers = mockk<PartFollowerRepository>().also {
        coEvery { it.followersOf(any()) } returns emptyList()
        coEvery { it.deleteForPart(any()) } returns 0
    }
    private val blocks = mockk<BlockService>(relaxed = true).also {
        coEvery { it.isBlockedEitherWay(any(), any()) } returns false
    }

    private fun service(entitlements: CustomerEntitlementService = entitlementServiceWith()) = PartService(
        parts.repo, parts.shareRepo, blocks, ContentFilter(emptyList()), profiles, store.repo,
        followers = followers, encoding = encoding, retrieval = retrieval, entitlements = entitlements, appScope = AppScope(),
    )

    private val service = service()
    private val versioning = VersioningService(store.repo, null, listOf(PartVersionAdapter(service)))

    private suspend fun commit(author: String, base: Int, text: String, token: String?): Int {
        val saved = versioning.saveDraft(author, VersionedType.PART, prt, SaveDraftRequest(base, null, PartSnapshot("Citations", text).toJson()))
        return versioning.commit(author, VersionedType.PART, prt, CommitRequest(saved.draft!!.rev), bearerToken = token).version
    }

    @Test
    fun `a part its creator makes is pushed with its id, version, name and text on their token`() = runTest {
        val created = service.createPart(owner, "Citations", "Cite every claim.", bearerToken = "tok")

        coVerify(timeout = 5_000) {
            encoding.encodePart(match {
                it.dataType == "PART" && it.data.partId == created.id && it.data.part_id == created.id &&
                    it.data.version == 1 && it.data.name == "Citations" && it.data.text == "Cite every claim." &&
                    it.modelName == EmbeddingConstants.MODEL_NAME
            }, "tok")
        }
    }

    @Test
    fun `a version its creator commits is pushed, one an editor commits or one without a token is not`() = runTest {
        parts.seed(prt, owner, "Citations", "one")
        parts.share(prt, editor, ShareRole.EDIT)

        commit(owner, 1, "two", "tok")
        commit(editor, 2, "three", "their-tok")
        commit(owner, 3, "four", null)

        coVerify(timeout = 5_000) { encoding.encodePart(match { it.data.version == 2 && it.data.text == "two" }, "tok") }
        coVerify(exactly = 0) { encoding.encodePart(match { it.data.version == 3 || it.data.version == 4 }, any()) }
    }

    @Test
    fun `the first commit of a part that was only a draft pushes v1`() = runTest {
        val id = service.newId()
        val started = versioning.startDraft(owner, VersionedType.PART, id, PartSnapshot("Tone", "Be warm.").toJson())

        versioning.commit(owner, VersionedType.PART, id, CommitRequest(started.draft!!.rev), bearerToken = "tok")

        coVerify(timeout = 5_000) { encoding.encodePart(match { it.data.partId == id && it.data.version == 1 }, "tok") }
    }

    @Test
    fun `a customer who can't index pushes nothing`() = runTest {
        val noVectorDb = service(entitlementServiceWith(ALL_ENTITLEMENTS.copy(isVectorDbStoringEnabled = false)))

        noVectorDb.createPart(owner, "Citations", "Cite every claim.", bearerToken = "tok")
        Thread.sleep(200)

        coVerify(exactly = 0) { encoding.encodePart(any(), any()) }
    }

    @Test
    fun `deleting a part deletes its vectors under its creator`() = runTest {
        parts.seed(prt, owner, "Citations", "one")

        service.deletePart(owner, prt)

        coVerify(timeout = 5_000) { retrieval.deletePartVectors(owner, prt) }
    }
}
