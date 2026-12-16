package com.genflowly.service

import com.genflowly.messages.PaygoMessage
import com.genflowly.messages.UsageMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.messages.requireInput
import com.genflowly.repository.CustomerProfileRepository
import java.time.LocalDate
import java.time.ZoneOffset
import java.time.format.DateTimeParseException
import java.time.temporal.ChronoUnit
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope

/**
 * The admin Customers page's usage view of one customer: validates the
 * customer id and the date window, then reads in parallel whether the
 * customer exists (one Query on `customerIdIndex`, Limit 1) and their
 * usage ([UsageSummaryService.getCustomerUsageReport]: one range Query on
 * CustomerAIUsage and one on the rate card).
 */
class CustomerUsageAdminService(
    private val profiles: CustomerProfileRepository,
    private val usageSummary: UsageSummaryService,
    private val today: () -> LocalDate = { LocalDate.now(ZoneOffset.UTC) },
) {
    /**
     * [customerId]'s usage between [from] and [to] (UTC "YYYY-MM-DD", both
     * inclusive, at most [MAX_DAYS] days). Without [to] the window ends
     * today; without [from] it is the [DEFAULT_DAYS] days up to [to].
     */
    suspend fun report(customerId: String?, from: String?, to: String?): CustomerUsageReport {
        val id = customerId?.trim().orEmpty()
        requireInput(
            id.isNotEmpty() && id.length <= CustomerAccountAdminService.MAX_CUSTOMER_ID_LENGTH,
            PaygoMessage.PAYGO_CUSTOMER_ID_INVALID, "max" to CustomerAccountAdminService.MAX_CUSTOMER_ID_LENGTH
        )
        val (start, end) = window(from, to)
        return coroutineScope {
            val account = async { profiles.getAccount(id) }
            val report = async { usageSummary.getCustomerUsageReport(id, start.toString(), end.toString()) }
            if (account.await() == null) {
                report.cancel()
                notFound(PaygoMessage.PAYGO_CUSTOMER_NOT_FOUND, "customerId" to id)
            }
            report.await()
        }
    }

    private fun window(from: String?, to: String?): Pair<LocalDate, LocalDate> {
        val end = to?.let(::date) ?: today()
        val start = from?.let(::date) ?: end.minusDays(DEFAULT_DAYS - 1)
        val days = ChronoUnit.DAYS.between(start, end) + 1
        requireInput(days in 1..MAX_DAYS, UsageMessage.USAGE_RANGE_INVALID, "max" to MAX_DAYS)
        return start to end
    }

    private fun date(value: String): LocalDate =
        try {
            LocalDate.parse(value.trim())
        } catch (e: DateTimeParseException) {
            invalidInput(UsageMessage.USAGE_RANGE_INVALID, "max" to MAX_DAYS)
        }

    companion object {
        const val MAX_DAYS = 90L
        const val DEFAULT_DAYS = 30L
    }
}
