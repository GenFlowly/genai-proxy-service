package com.genflowly.di

import com.genflowly.models.Instruction
import com.genflowly.models.ShareRole
import com.genflowly.models.api.EditorGraph
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.AgentSpecService
import com.genflowly.service.BlockService
import com.genflowly.service.answersFrom
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import org.koin.dsl.koinApplication
import org.koin.dsl.module
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The app's own export asks the shares what its customer may read (UA-838): without that check a shared
 * instruction's text would be missing from every export, and nobody told.
 */
class AgentExportWiringTest {

    @Test
    fun `the app's export carries an instruction shared with its customer, and nobody else's`() = runBlocking {
        val texts = mapOf("INS-own" to "Own text.", "INS-shared" to "Shared text.", "INS-private" to "Private text.")
        val rows = texts.map { (id, text) -> Instruction(id, if (id == "INS-own") "CU-A" else "CU-B", id, text, version = 1) }
        val instructions = mockk<InstructionRepository>(relaxed = true).also { repo ->
            repo.answersFrom { rows }
            coEvery { repo.getInstruction(any(), any(), any()) } answers { rows.firstOrNull { it.id == firstArg<String>() } }
        }
        val shares = mockk<ShareRepository>(relaxed = true).also {
            coEvery { it.getEntityShare(any(), any()) } returns null
            coEvery { it.getEntityShare("INS-shared", "CU-A") } returns ShareRole.VIEW
        }
        val app = koinApplication {
            allowOverride(true)
            modules(appModule(), module {
                single<DynamoDbClient> { mockk(relaxed = true) }
                single { instructions }
                single { shares }
                single { mockk<BlockService>().also { coEvery { it.isBlockedEitherWay(any(), any()) } returns false } }
            })
        }
        try {
            val specs = app.koin.get<AgentSpecService>()
            val carried = texts.filter { (id, text) ->
                val step = EditorGraphNode("a", "GENERATION", "Answer", """{"instruction_id":"$id","output_key":"generated_response"}""")
                val graph = EditorGraph(
                    name = "Draft", maxIterations = 5, entryPoint = "a", edges = """{"edges":[{"from":"a","to":"__end__"}]}""", nodes = listOf(step),
                )
                text in specs.specOf("CU-A", graph).spec.toString()
            }
            assertEquals(setOf("INS-own", "INS-shared"), carried.keys)
        } finally {
            app.close()
        }
    }
}
