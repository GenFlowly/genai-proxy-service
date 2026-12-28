package com.genflowly.repository

import java.time.Instant
import java.util.concurrent.atomic.AtomicLong

/**
 * The clock of a sequence under test: a minute on at every look, so that what was numbered before
 * is old enough to be seen everywhere. While it is [stopped], everything is of the same moment.
 */
class SequenceClock : () -> Instant {
    private val start = Instant.now()
    private val looks = AtomicLong()
    @Volatile var stopped = false

    override fun invoke(): Instant = start.plusSeconds(60 * if (stopped) looks.get() else looks.incrementAndGet())
}
