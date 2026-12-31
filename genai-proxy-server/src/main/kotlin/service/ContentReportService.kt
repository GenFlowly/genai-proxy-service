package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ReportMessage
import com.genflowly.messages.requireInput
import com.genflowly.models.ShareRole
import com.genflowly.models.api.ContentReportResponse
import com.genflowly.models.api.CreateContentReportRequest
import com.genflowly.models.api.ListContentReportsResponse
import com.genflowly.models.api.ReportAction
import com.genflowly.models.api.ReportResolution
import com.genflowly.models.api.ReportStatus
import com.genflowly.models.api.ReportedEntityType
import com.genflowly.models.api.ResolveContentReportRequest
import com.genflowly.models.api.SharedItemOwnerResponse
import com.genflowly.providers.SnsNotifier
import com.genflowly.repository.ContentReportRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.utils.nameShownToOthers
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import org.slf4j.LoggerFactory

class ReportNotAllowedException : Exception(ReportMessage.REPORT_NOT_ALLOWED.english), HasServerMessage {
    override val serverMessage = ReportMessage.REPORT_NOT_ALLOWED
    override val params = emptyMap<String, String>()
}
class ReportNotFoundException : Exception(ReportMessage.REPORT_NOT_FOUND.english), HasServerMessage {
    override val serverMessage = ReportMessage.REPORT_NOT_FOUND
    override val params = emptyMap<String, String>()
}
class ReportAlreadyResolvedException : Exception(ReportMessage.REPORT_ALREADY_RESOLVED.english), HasServerMessage {
    override val serverMessage = ReportMessage.REPORT_ALREADY_RESOLVED
    override val params = emptyMap<String, String>()
}

/** Reports of items shared with someone, and what an admin does about them. */
class ContentReportService(
    private val reportRepository: ContentReportRepository,
    private val conversationService: ConversationService,
    private val conversationRepository: ConversationRepository,
    private val instructionService: InstructionService,
    private val instructionRepository: InstructionRepository,
    private val customerProfileRepository: CustomerProfileRepository,
    private val purgeRepository: PurgeRepository,
    private val shareRepository: ShareRepository,
    private val snsNotifier: SnsNotifier,
    /** Bumps REPORTS when a report is filed or resolved, so the admin panel's cached list goes stale. */
    private val cacheVersionService: CacheVersionService? = null,
    /** Parts, reported and moderated as instructions are. */
    private val parts: PartService? = null,
    /** Tells the people an item is taken away from, and their Macs. */
    private val readers: ItemReaders = ItemReaders(shareRepository, null, null),
    /** How long a report is kept after it was filed or last resolved (DynamoDB TTL). */
    private val retention: Duration = DEFAULT_RETENTION,
    /** The admin panel's Reports page, linked from the support email; null leaves the link out. */
    private val reportsPageUrl: String? = null,
    private val clock: () -> Instant = Instant::now,
) {
    private val logger = LoggerFactory.getLogger(ContentReportService::class.java)

    /** False when this person had already reported the item. */
    suspend fun createReport(reporterCustomerId: String, request: CreateContentReportRequest): Boolean {
        val details = request.details?.trim()?.takeIf { it.isNotEmpty() }
        requireInput((details?.length ?: 0) <= MAX_DETAILS_CHARS, ReportMessage.REPORT_DETAILS_TOO_LONG, "max" to MAX_DETAILS_CHARS)
        val ownerId = ownerIfReportable(request.entityType, request.entityId, reporterCustomerId)
        val content = snapshot(request.entityType, request.entityId, ownerId, request.messageId)

        val report = ContentReportResponse(
            entityId = request.entityId,
            entityType = request.entityType,
            messageId = request.messageId,
            title = content.title,
            ownerCustomerId = ownerId,
            ownerUsername = usernameOf(ownerId),
            reporterCustomerId = reporterCustomerId,
            reporterUsername = usernameOf(reporterCustomerId),
            reason = request.reason,
            details = details,
            contentSnapshot = content.text,
            status = ReportStatus.OPEN,
            createdAt = clock().toString()
        )
        val created = reportRepository.createIfAbsent(report, clock().plus(retention))
        if (created) {
            bumpReports()
            emailSupport(report)
        }
        return created
    }

    /**
     * The owner of an item [callerCustomerId] can see and doesn't own. Their id and
     * username go only to someone the item is shared with directly; a public-link
     * reader gets their display name and the item's stand-in for the id
     * ([BlockedItem.standInId]), and blocks them by the item ([ownerToBlock]).
     */
    suspend fun ownerOfSharedItem(callerCustomerId: String, entityType: ReportedEntityType, entityId: String): SharedItemOwnerResponse {
        val ownerId = ownerIfReportable(entityType, entityId, callerCustomerId)
        val profile = customerProfileRepository.getCustomerProfileByCustomerId(ownerId)
        val sharedDirectly = when (entityType) {
            ReportedEntityType.CONVERSATION -> shareRepository.getConversationShare(entityId, callerCustomerId) != null
            ReportedEntityType.INSTRUCTION, ReportedEntityType.PART ->
                shareRepository.getSharesForEntity(entityId).any { it.first == callerCustomerId }
        }
        return SharedItemOwnerResponse(
            ownerCustomerId = if (sharedDirectly) ownerId else BlockedItem(entityType, entityId).standInId,
            ownerUsername = profile?.get(DynamoDBConstants.USERNAME_KEY)?.s()?.takeIf { sharedDirectly },
            ownerName = nameShownToOthers(profile?.get("name")?.s()),
            canBlock = profile != null,
            canRemove = sharedDirectly,
            alreadyReported = reportRepository.exists(entityId, callerCustomerId)
        )
    }

    /** Whom blocking from an item blocks: its owner, when [callerCustomerId] can see it and doesn't own it (else ReportNotAllowedException). */
    suspend fun ownerToBlock(callerCustomerId: String, entityType: ReportedEntityType, entityId: String): String =
        ownerIfReportable(entityType, entityId, callerCustomerId)

    suspend fun listReports(status: ReportStatus, limit: Int, cursor: String?): ListContentReportsResponse {
        val page = reportRepository.list(status, limit.coerceIn(1, MAX_PAGE_SIZE), cursor)
        return ListContentReportsResponse(page.reports, page.nextCursor, reportRepository.countOpen())
    }

    suspend fun resolveReport(
        adminCustomerId: String,
        entityId: String,
        reporterCustomerId: String,
        request: ResolveContentReportRequest
    ) {
        val report = reportRepository.get(entityId, reporterCustomerId) ?: throw ReportNotFoundException()
        val note = request.note?.trim()?.takeIf { it.isNotEmpty() }
        val now = clock().toString()
        try {
            applyResolution(adminCustomerId, report, request, note, now)
        } finally {
            // MAKE_PRIVATE resolves report by report, so a failure part-way has still changed some.
            bumpReports()
        }
        logger.info("Admin {} applied {} to the report on {}", adminCustomerId, request.action, entityId)
    }

    private suspend fun bumpReports() {
        cacheVersionService?.bumpSystem(com.genflowly.repository.CacheVersionRepository.Resource.REPORTS)
    }

    private suspend fun applyResolution(
        adminCustomerId: String,
        report: ContentReportResponse,
        request: ResolveContentReportRequest,
        note: String?,
        now: String,
    ) {
        val entityId = report.entityId
        when (request.action) {
            ReportAction.DISMISS -> resolve(report, ReportResolution.DISMISSED, note, adminCustomerId, now)
            ReportAction.RESOLVE -> resolve(report, ReportResolution.RESOLVED, note, adminCustomerId, now)
            ReportAction.MAKE_PRIVATE -> {
                if (report.status != ReportStatus.OPEN) throw ReportAlreadyResolvedException()
                when (report.entityType) {
                    ReportedEntityType.CONVERSATION -> purgeRepository.deleteConversationShares(entityId)
                    ReportedEntityType.INSTRUCTION, ReportedEntityType.PART ->
                        readers.takingAway(entityId, report.ownerCustomerId) { purgeRepository.deleteEntityShares(entityId) }
                }
                reportRepository.reporterIdsFor(entityId).forEach { reporter ->
                    reportRepository.resolveIfOpen(entityId, reporter, ReportResolution.MADE_PRIVATE, note, adminCustomerId, now, clock().plus(retention))
                }
            }
        }
    }

    private suspend fun resolve(report: ContentReportResponse, resolution: ReportResolution, note: String?, admin: String, now: String) {
        val updated = reportRepository.resolveIfOpen(report.entityId, report.reporterCustomerId, resolution, note, admin, now, clock().plus(retention))
        if (!updated) throw ReportAlreadyResolvedException()
    }

    /** The item's owner, when [customerId] can see the item and doesn't own it. */
    private suspend fun ownerIfReportable(entityType: ReportedEntityType, entityId: String, customerId: String): String {
        val role: ShareRole?
        val ownerId: String?
        when (entityType) {
            ReportedEntityType.CONVERSATION -> {
                role = conversationService.getConversationRole(entityId, customerId)
                ownerId = conversationRepository.getConversationById(entityId, customerId)?.customerId
            }
            ReportedEntityType.INSTRUCTION -> {
                val latest = instructionRepository.getLatestInstructionVersion(entityId)
                role = latest?.let { instructionService.getInstructionVersion(customerId, entityId, it)?.role }
                ownerId = latest?.let { instructionRepository.getInstruction(entityId, it)?.creator }
            }
            ReportedEntityType.PART -> {
                val latest = parts?.latest(entityId)
                role = latest?.let { parts?.accessOf(customerId, it)?.role }
                ownerId = latest?.creator
            }
        }
        if (role == null || role == ShareRole.OWNER || ownerId == null) throw ReportNotAllowedException()
        return ownerId
    }

    private data class Snapshot(val title: String?, val text: String)

    /**
     * What a report keeps of the item: its title and an excerpt of at most
     * [MAX_EXCERPT_CHARS] (the reported message, or the latest one when the
     * report names none; an instruction's or part's text). The admin opens
     * the item itself for more while it is shared.
     */
    private suspend fun snapshot(entityType: ReportedEntityType, entityId: String, ownerId: String, messageId: String?): Snapshot =
        when (entityType) {
            ReportedEntityType.CONVERSATION -> {
                val reported = messageId?.let { conversationRepository.getMessage(entityId, it) }
                    ?: conversationRepository.getNewestMessages(entityId, conversationRepository.getConversationHead(ownerId, entityId).recentMessageIds)
                        .lastOrNull()?.let { conversationRepository.getMessage(entityId, it.messageId) }
                Snapshot(
                    conversationRepository.getConversationTitle(entityId, ownerId),
                    reported?.let { excerpt("${it.role}: ${it.text}") }.orEmpty()
                )
            }
            ReportedEntityType.INSTRUCTION -> {
                val latest = instructionRepository.getLatestInstructionVersion(entityId)
                val instruction = latest?.let { instructionRepository.getInstruction(entityId, it) }
                Snapshot(instruction?.name, excerpt(instruction?.instructions.orEmpty()))
            }
            ReportedEntityType.PART -> {
                val part = parts?.latest(entityId)
                Snapshot(part?.name, excerpt(part?.text.orEmpty()))
            }
        }

    private fun excerpt(text: String): String = if (text.length <= MAX_EXCERPT_CHARS) text else text.take(MAX_EXCERPT_CHARS - 1) + "…"

    private suspend fun usernameOf(customerId: String): String? =
        customerProfileRepository.getCustomerProfileByCustomerId(customerId)?.get(DynamoDBConstants.USERNAME_KEY)?.s()

    /**
     * Tells support a report came in: ids and the reason, and a link to the
     * admin panel's Reports page. Never the item's title, text or the
     * reporter's details: the email leaves the system. The report is already
     * stored and shows in the admin panel, so a failed email must not fail
     * the request.
     */
    private suspend fun emailSupport(report: ContentReportResponse) {
        try {
            snsNotifier.notifySupport(
                subject = "[Report] ${report.entityType.name.lowercase()} ${report.reason.name.lowercase()}",
                message = buildString {
                    appendLine("A ${report.entityType.name.lowercase()} was reported. Open the admin panel's Reports page to act on it.")
                    reportsPageUrl?.let { appendLine(it) }
                    appendLine()
                    appendLine("Reason: ${report.reason}")
                    appendLine("Item: ${report.entityId}")
                    report.messageId?.let { appendLine("Message: $it") }
                    appendLine("Owner: ${report.ownerCustomerId}")
                    appendLine("Reporter: ${report.reporterCustomerId}")
                }
            )
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error("Failed to email the report on {}", report.entityId, e)
        }
    }

    companion object {
        const val MAX_DETAILS_CHARS = 1000
        const val MAX_PAGE_SIZE = com.genflowly.utils.PageCursor.MAX_LIMIT
        const val MAX_EXCERPT_CHARS = 500
        val DEFAULT_RETENTION: Duration = Duration.ofDays(90)
    }
}
