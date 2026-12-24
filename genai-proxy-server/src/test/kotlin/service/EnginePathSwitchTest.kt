package service

import com.genflowly.service.EnginePathSwitch
import com.genflowly.service.GenerationPath
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals

/** UA-583: which accounts' turns take the engine path, and that flipping back needs no deploy. */
class EnginePathSwitchTest {

    private val settings = mutableMapOf<String, Boolean?>()
    private var reads = 0
    private var clock = 0L

    private fun switch(accounts: Set<String> = emptySet(), everyone: Boolean = false) =
        EnginePathSwitch({ id -> reads++; settings[id] }, accounts, everyone, cacheMillis = 1_000, now = { clock })

    @Test
    fun `everyone stays on the Kotlin path by default`() = runTest {
        assertEquals(GenerationPath.KOTLIN, switch().pathFor("CU-1"))
    }

    @Test
    fun `an account on the allow-list takes the engine path, whatever the case of its id`() = runTest {
        val s = switch(accounts = setOf("cu-test"))
        assertEquals(GenerationPath.ENGINE, s.pathFor("CU-TEST"))
        assertEquals(GenerationPath.KOTLIN, s.pathFor("CU-OTHER"))
    }

    @Test
    fun `the global flag sends everyone`() = runTest {
        assertEquals(GenerationPath.ENGINE, switch(everyone = true).pathFor("CU-1"))
    }

    @Test
    fun `the account's own setting wins both ways`() = runTest {
        settings["CU-IN"] = true
        settings["CU-OUT"] = false
        val s = switch(accounts = setOf("cu-out"), everyone = true)
        assertEquals(GenerationPath.ENGINE, switch().pathFor("CU-IN"))
        assertEquals(GenerationPath.KOTLIN, s.pathFor("CU-OUT"))
    }

    @Test
    fun `flipping the account setting back takes effect once the cache expires, without a deploy`() = runTest {
        settings["CU-1"] = true
        val s = switch()
        assertEquals(GenerationPath.ENGINE, s.pathFor("CU-1"))
        settings["CU-1"] = false
        clock += 999
        assertEquals(GenerationPath.ENGINE, s.pathFor("CU-1"))
        assertEquals(1, reads)
        clock += 1
        assertEquals(GenerationPath.KOTLIN, s.pathFor("CU-1"))
        assertEquals(2, reads)
    }

    @Test
    fun `a failed read leaves it to the env settings`() = runTest {
        val s = EnginePathSwitch({ throw IllegalStateException("ddb down") }, setOf("cu-1"), everyone = false)
        assertEquals(GenerationPath.ENGINE, s.pathFor("CU-1"))
        assertEquals(GenerationPath.KOTLIN, s.pathFor("CU-2"))
    }
}
