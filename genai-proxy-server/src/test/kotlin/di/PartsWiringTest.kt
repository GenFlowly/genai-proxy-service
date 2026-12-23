package com.genflowly.di

import com.genflowly.service.InstructionService
import com.genflowly.service.PartRenderCascade
import com.genflowly.service.PartService
import com.genflowly.service.VersioningService
import io.mockk.mockk
import org.koin.dsl.koinApplication
import org.koin.dsl.module
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import kotlin.test.Test
import kotlin.test.assertSame

/** The parts services and the versioning system reach each other lazily: each resolves, once. */
class PartsWiringTest {

    @Test
    fun `the parts services and the versioning system resolve without a cycle`() {
        val app = koinApplication {
            allowOverride(true)
            modules(appModule(), module { single<DynamoDbClient> { mockk(relaxed = true) } })
        }
        try {
            val koin = app.koin
            val versioning = koin.get<VersioningService>()
            koin.get<PartRenderCascade>()
            koin.get<InstructionService>()
            koin.get<PartService>()
            assertSame(versioning, koin.get<VersioningService>())
        } finally {
            app.close()
        }
    }
}
