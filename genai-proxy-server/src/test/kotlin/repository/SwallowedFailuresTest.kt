package com.genflowly.repository

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * A failed database call is an error, never "there is none": whoever asks would make an item again, share a deleted chat
 * or tell the Mac that its change is stored. So no repository method catches every failure and goes on, but for the ones
 * [KEPT] gives a reason for. The same goes for the [SERVICES] that answer from what they read themselves. Code is read by its indentation, as the formatter writes it.
 */
class SwallowedFailuresTest {

    private val sources = File("src/main/kotlin/repository").walkTopDown().filter { it.extension == "kt" }.sortedBy { it.name }.toList() +
        SERVICES.map { File("src/main/kotlin/service/$it.kt") }

    @Test
    fun `no repository method goes on after any failure, but for those with a reason`() {
        assertTrue(sources.size > 30, "only ${sources.size} files were looked at")
        val found = sources.flatMap { file -> swallowing(file.readLines()).map { "${file.nameWithoutExtension}.$it" } }.groupingBy { it }.eachCount()
        val times = KEPT.mapValues { it.value.times }

        assertEquals(emptyMap(), found.filter { (method, count) -> method !in UNDUE && count > (times[method] ?: 0) }, "let the failure through, or give the reason in KEPT")
        assertEquals(emptySet(), UNDUE - found.keys, "no longer in the code: take it out of UNDUE")
        assertEquals(emptyMap(), times.filter { (method, count) -> count > (found[method] ?: 0) }, "no longer in the code: take it out of KEPT")
    }

    @Test
    fun `every way to swallow a failure is found, and letting it through isn't`() {
        fun of(vararg body: String) = swallowing(listOf("class R {", "    suspend fun read(id: String): Row? {") + body.map { "        $it" } + listOf("    }", "}"))

        for (type in listOf("Exception", "Throwable", "RuntimeException", "SdkException", "DynamoDbException", "software.amazon.awssdk.core.exception.SdkException")) {
            assertEquals(listOf("read"), of("try {", "    return db.get(id)", "} catch (e: $type) {", "    logger.error(\"no\", e)", "    null", "}"), type)
        }
        assertEquals(listOf("read"), of("return try { db.get(id) } catch (_: Exception) { null }"))
        assertEquals(listOf("read"), of("try {", "    db.get(id)", "} catch (e: Exception) {", "    e.refusal()?.let { throw it }", "    emptyList()", "}"))
        assertEquals(listOf("read"), of("try {", "    db.get(id)", "} catch (e: Exception) {", "    if (e.isRare()) return null", "    throw e", "}"))
        assertEquals(listOf("read"), of("try {", "    db.get(id)", "} catch (e: Exception) {", "}"))
        assertEquals(listOf("read"), of("return runCatching { db.get(id) }.getOrNull()"))
        assertEquals(listOf("read"), of("runCatching {", "    db.get(id)", "}.onFailure { logger.warn(\"no\") }"))
        assertEquals(listOf("read"), swallowing(listOf("class R {", "    fun read(id: String): Row? = try {", "        db.get(id)", "    } catch (e: Exception) {", "        null", "    }", "}")))

        assertEquals(listOf("read"), of("try {", "    db.get(id)", "} catch (", "    e: Exception", ") {", "    null", "}"))
        assertEquals(listOf("read"), of("try {", "    db.get(id)", "} catch (e: Exception)", "{", "    null", "}"))

        assertEquals(emptyList(), of("try {", "    db.get(id)", "} catch (e: Exception) {", "    logger.error(\"no\", e)", "    throw e", "}"))
        assertEquals(emptyList(), of("try {", "    db.get(id)", "} catch (e: Exception) {", "    notFound(NONE)", "}"))
        assertEquals(emptyList(), of("try {", "    db.get(id)", "} catch (e: ConditionalCheckFailedException) {", "    null", "}"))
        assertEquals(emptyList(), of("return text?.let { runCatching { Instant.parse(it) }.getOrNull() }"))
        assertEquals(emptyList(), of("// runCatching { db.get(id) } catch (e: Exception) { null }"))
    }

    /** A batch call answers with what DynamoDB had no capacity for, instead of failing. What is left must be asked for again, and fail in the end. */
    @Test
    fun `every batch call is one that deals with what is left over`() {
        val found = sources.flatMap { file ->
            val code = codeOf(file.readLines())
            code.indices.filter { BATCH_CALL.containsMatchIn(code[it]) }.map { "${file.nameWithoutExtension}.${methodAt(code, it)}" }
        }.toSet()

        assertEquals(BATCHES, found, "use batchGetWithRetry or batchWriteWithRetry, or deal with what is left over and name the method in BATCHES")
    }

    /** [lines] without comments, a catch or runCatching that is spread over lines put on its first. */
    private fun codeOf(lines: List<String>): List<String> {
        val code = lines.map { line -> if (line.trimStart().let { it.startsWith("//") || it.startsWith("*") || it.startsWith("/*") }) "" else line }.toMutableList()
        for (at in code.indices.filter { OPEN_CATCH.containsMatchIn(code[it]) }) {
            var next = at + 1
            while (next < code.size && next <= at + 4 && !code[at].trimEnd().endsWith("{")) {
                code[at] = code[at].trimEnd() + (if (code[at].trimEnd().endsWith("(") || code[next].trimStart().startsWith(")")) "" else " ") + code[next].trim()
                code[next++] = ""
            }
        }
        return code
    }

    /** The methods of [lines] that catch every failure, or every one of the database's, and don't throw it again; one more time for each such place. */
    private fun swallowing(lines: List<String>): List<String> {
        val code = codeOf(lines)
        return code.indices.flatMap { at ->
            CATCH.findAll(code[at]).filter { !rethrows(blockAt(code, at, it.range.last + 1)) }.map { methodAt(code, at) }.toList() +
                RUN_CATCHING.findAll(code[at]).filter { !PARSES.containsMatchIn(blockAt(code, at, it.range.last + 1).joinToString("\n")) }.map { methodAt(code, at) }.toList()
        }
    }

    /** The statements of the block that opens before column [from] of line [at]. */
    private fun blockAt(code: List<String>, at: Int, from: Int): List<String> {
        val sameLine = code[at].substring(from)
        if (sameLine.isNotBlank()) return sameLine.substringBefore('}').split(';').map { it.trim() }.filter { it.isNotEmpty() }
        val indent = indentOf(code[at])
        return code.drop(at + 1).takeWhile { it.isBlank() || indentOf(it) > indent }.map { it.trim() }.filter { it.isNotEmpty() }
    }

    private fun rethrows(block: List<String>): Boolean = block.lastOrNull()?.let(THROWS::containsMatchIn) == true && block.none { RETURN.containsMatchIn(it) }

    private fun methodAt(code: List<String>, at: Int): String {
        val indent = indentOf(code[at])
        return (at downTo 0).firstNotNullOfOrNull { i -> FUN.find(code[i])?.takeIf { i == at || indentOf(code[i]) <= minOf(indent, MEMBER) }?.groupValues?.get(1) } ?: "?"
    }

    private fun indentOf(line: String) = line.length - line.trimStart().length

    private class Kept(val reason: String, val times: Int = 1)

    private companion object {
        val CATCH = Regex("""\bcatch \(\w+: (?:[\w.]+\.)?(?:Exception|Throwable|RuntimeException|SdkException|SdkClientException|SdkServiceException|AwsServiceException|DynamoDbException)\) \{""")
        val RUN_CATCHING = Regex("""\brunCatching \{""")
        /** Reading a stored text, which no database call is part of. */
        val PARSES = Regex("""^\s*(?:Instant\.parse|\w+\.valueOf|[\w.]*[jJ]son(?:Parser)?\.(?:decodeFromString|parseToJsonElement)|String\(Base64)""")
        val THROWS = Regex("""^(?:throw |(?:invalidInput|notFound|conflict)\()""")
        /** Of a class's own methods, or less: a function within one has its name. */
        const val MEMBER = 4
        /** A catch or runCatching whose block opens on a later line. */
        val OPEN_CATCH = Regex("""\b(?:catch\s*(?:\([^{]*)?|runCatching)$""")
        val BATCH_CALL = Regex("""\.?\bbatch(?:Get|Write)Item\(""")
        val BATCHES = setOf(
            "DynamoSupport.batchGetWithRetry", "DynamoSupport.batchWriteWithRetry",
            "CodingAuditRepository.deleteKeys", "ConversationRepository.rowsById", "ConversationRepository.writeMessages",
            "CustomerBlockRepository.isBlockedEitherWay", "EntityVersionRepository.deleteKeys", "PartFollowerRepository.deleteKeys",
            "PartRepository.delete", "ProviderStatsRepository.putRun", "PurgeRepository.deleteKeys",
        )
        val RETURN = Regex("""\breturn\b""")
        val FUN = Regex("""\bfun (?:<[^>]*> )?(?:[\w.<>?]+\.)?(\w+)\(""")

        /** What agents and helpers there are, which decides what can be changed and deleted. */
        val SERVICES = listOf("GraphService", "HelperService", "ItemReaders", "MemoryCleanup")

        /** Without a reason, and to go. */
        val UNDUE = emptySet<String>()

        val KEPT = mapOf(
            "BuildSyncSequenceRepository.numbered" to Kept("the item is stored; its number is given again later (LATER_MS)"),
            "ContextSnapshotRepository.decode" to Kept("a stored snapshot nobody can read is left out; no database call"),
            "ConversationRepository.touchConversation" to Kept("answers FAILED, not that there is no chat"),
            "ConversationRepository.dropOldRecentMessages" to Kept("a clean-up the next message does again"),
            "ConversationRepository.addPendingRun" to Kept("must not end a reply that runs; without it a reload can't take it up again"),
            "ConversationRepository.removePendingRun" to Kept("answers that the run is still listed, and the caller asks again"),
            "ConversationRepository.updateConversationTitle" to Kept("a generated title that isn't kept must not end the reply it came with"),
            "ConversationRepository.decodeStartKey" to Kept("a page mark nobody can read starts from the beginning; no database call"),
            "ConversationRepository.resolveVendors" to Kept("the vendors are read already; only keeping them on the chat failed"),
            "ConversationRepository.getConversationsByProject" to Kept("a page mark nobody can read starts from the beginning; no database call"),
            "ConversationRepository.awaitListed" to Kept("the messages are stored; only waiting for the index ends"),
            "ConversationRepository.writeMessages" to Kept("only a throttled batch, whose messages are written again"),
            "ConversationRepository.recordBuildMessages" to Kept("only a transaction refused as invalid, whose messages are numbered again in halves; one message's failure goes through"),
            "ConversationRepository.countUsage" to Kept("the reply is stored; its cost must not take it back"),
            "ConversationRepository.stampChatRow" to Kept("the change is stored; the Macs hear of it with the chat's next one"),
            "CustomerCredentialsRepository.initCustomerApiKey" to Kept("a sign-up goes on; the row is made with the first key"),
            "CustomerCredentialsRepository.promoteStagedApiKey" to Kept("the failed write goes through; only taking its staged copy away failed as well"),
            "CustomerProfileRepository.getCustomerProfile" to Kept("the profile is read already; the next read makes its user name"),
            "DeveloperApiKeyRepository.updateDeveloperApiKeyLastUsed" to Kept("the time a key was last used, which must not refuse the call"),
            "GraphService.instructionRefOf" to Kept("a stored step nobody can read names no instruction; no database call"),
            "GraphService.systemAgents" to Kept("a person's own agents are listed without the built-in ones, which are read again with the next list; nothing is changed or deleted by it"),
            "GraphService.nameOf" to Kept("only the name an agent's step shows for its instruction"),
            "GraphService.usageOf" to Kept("only how often an agent was used, shown beside it", times = 2),
            "ItemReaders.changed" to Kept("the change is stored; who has the item is read again until they are told (later)"),
            "MemoryCleanup.begin" to Kept("the job is stored; the sweep runs it"),
            "MemoryCleanup.allOf" to Kept("the first failure goes through once the rest was tried"),
            "MemoryCleanup.deleteVectors" to Kept("they are left to the account's job; a failure to store that goes through"),
            "MessageSequenceIndex.isFilled" to Kept("answers that the index isn't filled, and the messages are read without it"),
            "MessageSequenceIndex.heads" to Kept("reads the same messages without the index, and that failure goes through"),
            "MessageSequenceIndex.newest" to Kept("reads the same messages without the index, and that failure goes through"),
            "ProjectRepository.getProjectsPage" to Kept("a page mark nobody can read starts from the beginning; no database call"),
            "PurgeRepository.deleteMemoryRuns" to Kept("a run whose time nobody can read counts as past; no database call"),
            "UsageRollupRepository.incrementLlmUsage" to Kept("a share of a reply's cost, each stored on its own; the reply stands", times = 2),
            "UsageRollupRepository.addCapUsage" to Kept("the same cost in the month's sum; the reply stands"),
        )
    }
}
