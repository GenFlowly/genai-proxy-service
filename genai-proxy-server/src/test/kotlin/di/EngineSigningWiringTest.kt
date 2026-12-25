package com.genflowly.di

import com.genflowly.config.AppConfig
import com.genflowly.config.SecretValue
import io.ktor.client.HttpClient
import org.koin.dsl.koinApplication
import org.koin.dsl.module
import kotlin.test.Test
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull

/** UA-679: a production proxy that could not sign its engine calls does not start. */
class EngineSigningWiringTest {

    private fun client(config: AppConfig): HttpClient {
        val app = koinApplication {
            allowOverride(true)
            modules(appModule(), module { single { config } })
        }
        try {
            return app.koin.get<HttpClient>()
        } finally {
            app.close()
        }
    }

    @Test
    fun `a production proxy without the engine key fails to build its client`() {
        val config = AppConfig.fromEnv().copy(environment = "production", engineServiceKey = null)
        val failure = assertFailsWith<Exception> { client(config) }
        val causes = generateSequence(failure as Throwable) { it.cause }.toList()
        kotlin.test.assertTrue(causes.any { it is IllegalStateException && "ENGINE_SERVICE_KEY" in it.message.orEmpty() }, causes.toString())
    }

    @Test
    fun `with the key, or outside production, the client is built`() {
        assertNotNull(client(AppConfig.fromEnv().copy(environment = "production", engineServiceKey = SecretValue("k".repeat(40)))))
        assertNotNull(client(AppConfig.fromEnv().copy(environment = "development", engineServiceKey = null)))
    }
}
