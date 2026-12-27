package com.genflowly.config

import org.junit.jupiter.api.Test
import java.io.File
import java.lang.reflect.Method
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * JUnit leaves out, without a word, a @Test method that returns a value. In
 * Kotlin `fun x() = runBlocking { ... }` returns whatever its last line does:
 * write `runBlocking<Unit>`.
 */
class EveryTestRunsTest {

    private val classes = File(EveryTestRunsTest::class.java.protectionDomain.codeSource.location.toURI())

    private fun testMethods(): List<Method> = classes.walkTopDown()
        .filter { it.extension == "class" }
        .map { it.relativeTo(classes).path.removeSuffix(".class").replace(File.separatorChar, '.') }
        .mapNotNull { name -> runCatching { Class.forName(name, false, EveryTestRunsTest::class.java.classLoader).declaredMethods }.getOrNull() }
        .flatMap { it.asSequence() }
        .filter { it.isAnnotationPresent(Test::class.java) }
        .toList()

    @Test
    fun `no test returns a value`() {
        val methods = testMethods()
        assertTrue(methods.size > 1000, "only ${methods.size} tests were looked at")
        assertEquals(emptyList(), methods.filter { it.returnType != Void.TYPE }.map { "${it.declaringClass.name}: ${it.name}" })
    }
}
