package com.genflowly.di

import com.genflowly.service.BackgroundRunHolds
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.GenerationAgentExecutor
import com.genflowly.service.InstructionService
import io.mockk.mockk
import org.koin.dsl.koinApplication
import org.koin.dsl.module
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.test.assertSame

/** A saved key ends the holds the generations keep only when all of them have the same ones. */
class BackgroundRunHoldsWiringTest {

    private fun field(owner: Any, name: String): Any? = owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)

    @Test
    fun `the running proxy's keys, generations and backfill share the holds, and the prices are read`() {
        val app = koinApplication {
            allowOverride(true)
            modules(appModule(), module { single<DynamoDbClient> { mockk(relaxed = true) } })
        }
        try {
            val holds = app.koin.get<BackgroundRunHolds>()
            val executor = app.koin.get<GenerationAgentExecutor>()
            assertSame(holds, field(executor, "holds"))
            assertSame(holds, field(app.koin.get<InstructionService>(), "holds"))
            assertSame(holds, field(app.koin.get<CustomerCredentialsService>(), "holds"))
            assertNotNull(field(executor, "catalog"))
        } finally {
            app.close()
        }
    }
}
