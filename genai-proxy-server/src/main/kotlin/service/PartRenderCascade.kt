package com.genflowly.service

import com.genflowly.messages.ConflictException
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.models.Instruction
import com.genflowly.models.Part
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.repository.PartFollowerRepository
import com.genflowly.di.AppScope
import java.time.Duration
import java.time.Instant
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.random.Random
import com.genflowly.utils.mapConcurrently
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * The part one cascade run re-renders, read once for the run: its latest
 * version and its shares. Within the run (this element in the coroutine
 * context) each follower's visibility check and render use them instead of
 * reading them again ([PartService.latestSeenBy]); nothing outlives the run,
 * so the next commit reads afresh.
 */
class CascadePart(
    val partId: String,
    val latest: Part?,
    val shares: List<Pair<String, ShareRole>>,
) : AbstractCoroutineContextElement(CascadePart) {
    companion object Key : CoroutineContext.Key<CascadePart>
}

/** Finishes the re-renders [latest], an instruction's latest version, still waits for; true when it committed one. */
fun interface RenderHealer {
    suspend fun heal(latest: Instruction): Boolean
}

/**
 * A part's new version re-rendered into every instruction that follows it
 * and whose owner can see it (an unshared follower keeps the text it had
 * until a share and the part's next commit): each gets a version of its own
 * through the system path (reason PART_UPDATED, author the part's
 * committer), one transaction each. Every follower is marked first, oldest
 * placement first; then up to [RENDER_PARALLELISM] re-render at once, each
 * clearing its own mark after, all from one read of the part ([CascadePart]). One that fails keeps its mark, with the code
 * when it was refused, and the next read of its latest ([heal]) or the next
 * [sweep] finishes it.
 */
class PartRenderCascade(
    private val followers: PartFollowerRepository,
    private val instructions: InstructionService,
    private val versioning: VersioningService,
) : RenderHealer {

    /** Re-renders [partId] v[version], committed by [authorId], into its followers. */
    suspend fun run(partId: String, version: Int, authorId: String) {
        val following = try {
            followers.followersOf(partId).filter { it.followsLatest }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Couldn't read the followers of part $partId; none re-rendered to v$version" }
            return
        }
        val marked = following.filter { follower ->
            try {
                followers.markPending(partId, follower.instructionId, version, authorId)
                true
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn(e) { "Couldn't mark ${follower.instructionId} for part $partId v$version" }
                false
            }
        }
        val part = try {
            instructions.cascadePart(partId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn(e) { "Couldn't read part $partId for its re-renders; each follower reads it" }
            null
        }
        val done = withContext(part ?: EmptyCoroutineContext) {
            marked.mapConcurrently(RENDER_PARALLELISM) { follower ->
                try {
                    rerender(follower.instructionId, partId, version, authorId)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    logger.warn(e) { "Re-render of ${follower.instructionId} for part $partId v$version failed; it stays marked" }
                    false
                }
            }
        }.count { it }
        if (following.isNotEmpty()) logger.info { "Re-rendered part $partId v$version into $done of ${following.size} instruction(s)" }
    }

    override suspend fun heal(latest: Instruction): Boolean {
        val waiting = try {
            followers.partsOf(latest.id).filter { it.followsLatest && it.pendingRender != null && it.failedCode == null }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn(e) { "Couldn't read the re-renders ${latest.id} waits for" }
            return false
        }
        var committed = false
        waiting.forEach { follower ->
            val to = follower.pendingRender!!
            if (renderedVersion(latest, follower.partId) >= to) {
                followers.clearPending(follower.partId, latest.id, renderedVersion(latest, follower.partId))
            } else {
                committed = rerender(latest.id, follower.partId, to, follower.pendingBy ?: latest.creator) || committed
            }
        }
        return committed
    }

    /**
     * Commits [instructionId]'s blocks rendered afresh, waiting for [partId]
     * v[to] by [authorId]; true when it committed a version. A conflict (the
     * instruction committed meanwhile) is tried once more.
     */
    private suspend fun rerender(instructionId: String, partId: String, to: Int, authorId: String): Boolean {
        repeat(ATTEMPTS) { attempt ->
            try {
                val latest = instructions.latestRow(instructionId)
                if (latest == null) {
                    followers.remove(partId, instructionId)
                    return false
                }
                val from = latest.frozen[partId]?.version
                if (from != null && from >= to) {
                    followers.clearPending(partId, instructionId, from)
                    return false
                }
                if (!instructions.canSeePart(latest.creator, partId)) {
                    followers.clearPending(partId, instructionId, to)
                    return false
                }
                val stale = InstructionSnapshot.of(latest).let { it.copy(frozen = it.frozen - partId) }
                val details = mapOf("partId" to partId, "from" to (from?.toString() ?: ""), "to" to to.toString(), "by" to authorId)
                val version = versioning.commitSystem(authorId, VersionedType.INSTRUCTION, instructionId, latest.version ?: 1, stale.toJson(), VersionReason.PART_UPDATED, details)
                followers.clearPending(partId, instructionId, instructions.versionOf(instructionId, version)?.let { renderedVersion(it, partId) } ?: to)
                return true
            } catch (e: CancellationException) {
                throw e
            } catch (e: ConflictException) {
                if (attempt == ATTEMPTS - 1) logger.warn { "Re-render of $instructionId for part $partId v$to kept conflicting; it stays marked" }
            } catch (e: Exception) {
                val code = (e as? HasServerMessage)?.serverMessage?.name
                logger.warn(e) { "Re-render of $instructionId for part $partId v$to failed (${code ?: "no code"}); it stays marked" }
                if (code != null) followers.markFailed(partId, instructionId, code)
                return false
            }
        }
        return false
    }

    /**
     * Finishes the marks a crash or a failure left: those marked (or last
     * claimed) more than [MARK_AGE] before [now], not refused with a code.
     * Each is claimed first, so another instance's sweep that read the same
     * mark leaves it; a second re-render of the same version would be refused
     * by the commit's own condition anyway. Returns how many it re-rendered.
     */
    suspend fun sweep(now: Instant = Instant.now()): Int {
        var healed = 0
        for (mark in followers.pendingBefore(now.minus(MARK_AGE).toString(), SWEEP_BATCH)) {
            val to = mark.pendingRender ?: continue
            val seenAt = mark.pendingAt ?: continue
            if (mark.failedCode != null) continue
            if (!followers.claimPending(mark.partId, mark.instructionId, seenAt, now.toString())) continue
            val by = mark.pendingBy ?: instructions.latestRow(mark.instructionId)?.creator ?: continue
            if (rerender(mark.instructionId, mark.partId, to, by)) healed++
        }
        if (healed > 0) logger.info { "Sweep re-rendered $healed instruction(s) a part commit left marked" }
        return healed
    }

    /**
     * Commits [instructionId] with [partId]'s box turned into the text it last
     * rendered with, by [customerId] (reason PART_REMOVED): the part is being
     * deleted. A conflict (the instruction committed meanwhile) is tried again,
     * [FREEZE_ATTEMPTS] times in all; an instruction deleted meanwhile has no box left.
     */
    suspend fun freeze(customerId: String, instructionId: String, partId: String) {
        repeat(FREEZE_ATTEMPTS) { attempt ->
            val latest = instructions.latestRow(instructionId) ?: return
            val text = latest.frozen[partId]?.text.orEmpty()
            val blocks = InstructionRenderer.partAsText(latest.content, partId, text)
            val snapshot = InstructionSnapshot(latest.name, latest.instructions, blocks, latest.frozen - partId)
            try {
                versioning.commitSystem(
                    customerId, VersionedType.INSTRUCTION, instructionId, latest.version ?: 1, snapshot.toJson(), VersionReason.PART_REMOVED, mapOf("partId" to partId),
                )
                return
            } catch (e: ConflictException) {
                if (attempt == FREEZE_ATTEMPTS - 1) throw e
                delay(Random.nextLong(FREEZE_PAUSE_MS * (attempt + 1)))
            } catch (e: Exception) {
                if ((e as? HasServerMessage)?.serverMessage != VersionMessage.VERSION_ITEM_NOT_FOUND) throw e
                return
            }
        }
    }

    private fun renderedVersion(instruction: Instruction, partId: String): Int = instruction.frozen[partId]?.version ?: 0

    companion object {
        /** How many followers one part commit re-renders at once. */
        const val RENDER_PARALLELISM = 4
        private const val ATTEMPTS = 2
        /** How often a part's deletion asks a busy instruction again, and the longest first pause between two tries. */
        private const val FREEZE_ATTEMPTS = 8
        private const val FREEZE_PAUSE_MS = 25L
        private const val SWEEP_BATCH = 50
        private val MARK_AGE: Duration = Duration.ofMinutes(1)
    }
}

/**
 * Runs [PartRenderCascade.sweep] soon after start and every few minutes,
 * each instance at its own jittered times. Safe on every instance: marks
 * are claimed conditionally.
 */
class PartRenderSweep(
    private val cascade: PartRenderCascade,
    private val appScope: AppScope,
    private val random: Random = Random.Default,
) {
    fun start() {
        appScope.launch {
            logger.info { "Part re-render sweep started (every ${INTERVAL.toMinutes()} min)" }
            delay(random.nextLong(JITTER.toMillis()))
            while (true) {
                try {
                    cascade.sweep()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    logger.warn(e) { "Part re-render sweep failed" }
                }
                delay(INTERVAL.toMillis() + random.nextLong(JITTER.toMillis()))
            }
        }
    }

    private companion object {
        val INTERVAL: Duration = Duration.ofMinutes(3)
        val JITTER: Duration = Duration.ofSeconds(30)
    }
}
