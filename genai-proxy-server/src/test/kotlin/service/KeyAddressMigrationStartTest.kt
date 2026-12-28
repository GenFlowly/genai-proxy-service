package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.ToolCredentialsPage
import com.genflowly.service.KeyAddressMigration.Mode
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.confirmVerified
import io.mockk.mockk
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/** When the migration of the keys' addresses runs after a boot (UA-810); what it writes is ConnectorKeyAddressesContractTest's. */
@OptIn(ExperimentalCoroutinesApi::class)
class KeyAddressMigrationStartTest {

    private val appScope = AppScope()
    private val keys = mockk<CustomerCredentialsRepository>().also {
        coEvery { it.isKeyAddressMigrationDone() } returns false
        coEvery { it.scanToolCredentials(any()) } returns ToolCredentialsPage(emptyList(), null)
        coEvery { it.markKeyAddressMigrationDone() } returns Unit
    }
    private val tools = mockk<CustomerToolsRepository>().also { coEvery { it.countConnectorsNaming(any()) } returns 0 }

    private fun migration(mode: Mode) = KeyAddressMigration(keys, tools, appScope, mode)

    @AfterTest
    fun tearDown() = appScope.shutdown()

    @Test
    fun `applied, it waits until no instance without the switch is left before it reads a key`() = runTest {
        assertEquals(10, KeyAddressMigration.START_AFTER.toMinutes())
        val job = assertNotNull(migration(Mode.APPLY).start(StandardTestDispatcher(testScheduler)))
        advanceTimeBy(KeyAddressMigration.START_AFTER.toMillis())
        coVerify(exactly = 0) { keys.scanToolCredentials(any()) }
        coVerify(exactly = 0) { keys.markKeyAddressMigrationDone() }
        runCurrent()
        job.join()
        coVerify(exactly = 1) { keys.scanToolCredentials(any()) }
        coVerify(exactly = 1) { keys.markKeyAddressMigrationDone() }
    }

    @Test
    fun `a dry run counts at once and leaves no marker`() = runTest {
        val job = assertNotNull(migration(Mode.DRY_RUN).start(StandardTestDispatcher(testScheduler)))
        runCurrent()
        job.join()
        assertEquals(0, testScheduler.currentTime)
        coVerify(exactly = 1) { keys.scanToolCredentials(any()) }
        coVerify(exactly = 0) { keys.markKeyAddressMigrationDone() }
    }

    @Test
    fun `off, it touches nothing`() = runTest {
        assertNull(migration(Mode.OFF).start(StandardTestDispatcher(testScheduler)))
        advanceTimeBy(KeyAddressMigration.START_AFTER.toMillis() * 2)
        confirmVerified(keys, tools)
    }
}
