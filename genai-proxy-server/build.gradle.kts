import org.gradle.api.tasks.testing.logging.TestExceptionFormat
import org.gradle.api.tasks.testing.logging.TestLogEvent

plugins {
    kotlin("jvm") version "2.0.21"
    kotlin("plugin.serialization") version "2.0.21"
    id("io.ktor.plugin") version "3.1.3"
    application
}

group = "com.genflowly"
version = "0.0.1"

application {
    mainClass = "io.ktor.server.netty.EngineMain"
}

repositories {
    mavenCentral()
}

// Ktor's version (gradle.properties ktor_version) for the modules named with one; the rest take
// it from the Ktor plugin's BOM, which must stay on the same version.
val ktor_version: String by project

dependencies {
    // Netty, which ktor-server-netty brings in, on the latest patch of its 4.1 line.
    implementation(platform("io.netty:netty-bom:4.1.142.Final"))
    implementation("io.ktor:ktor-server-core-jvm")
    implementation("io.ktor:ktor-server-netty")
    implementation("io.ktor:ktor-server-core")
    implementation("io.ktor:ktor-server-config-yaml")
    // Agent specs (YAML import/export with line numbers)
    implementation("org.yaml:snakeyaml:2.3")
    testImplementation("io.ktor:ktor-server-test-host")
    testImplementation(kotlin("test"))
    testImplementation("org.junit.jupiter:junit-jupiter:5.10.2")
    testImplementation("io.mockk:mockk:1.13.13")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.8.1")
    testImplementation("io.ktor:ktor-client-mock:$ktor_version")
    // DynamoDB contract tests: repositories against DynamoDB Local in Docker
    testImplementation("org.testcontainers:testcontainers:2.0.5")
    // Log capture (ListAppender) in tests that prove a secret is never logged
    testImplementation("ch.qos.logback:logback-classic:1.5.13")

    implementation("io.ktor:ktor-server-cors:$ktor_version")
    implementation("io.ktor:ktor-server-call-logging:$ktor_version")
    implementation("io.ktor:ktor-server-call-id:$ktor_version")

    // Metrics: Prometheus registry + /metrics, scraped by Fly's org Prometheus
    implementation("io.ktor:ktor-server-metrics-micrometer:$ktor_version")
    implementation("io.micrometer:micrometer-registry-prometheus:1.13.6")
    // Structured JSON logs (Grafana/Loki-queryable), request_id via MDC.
    // Compile scope: utils/LogValueMasker implements its ValueMasker.
    implementation("net.logstash.logback:logstash-logback-encoder:8.0")
    // MDCContext: AppScope jobs keep the launching request's request_id.
    // Already on the runtime classpath via ktor-server-call-logging; pinned
    // to the version that resolves there.
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-slf4j:1.10.1")

    // OpenAPI spec generation from routes + Swagger UI
    implementation("io.github.smiley4:ktor-openapi:5.1.0")
    implementation("io.github.smiley4:ktor-swagger-ui:5.1.0")
    // Compile-time access to the OpenAPI model for the postBuild spec hook
    // (transitive runtime dep of ktor-openapi; version matched to its parser)
    implementation("io.swagger.core.v3:swagger-models:2.2.26")
    api("io.ktor:ktor-server-content-negotiation:$ktor_version")
    api("io.ktor:ktor-serialization-kotlinx-json:$ktor_version")

    // Ktor Client
    implementation("io.ktor:ktor-client-core:$ktor_version")
    implementation("io.ktor:ktor-client-cio:$ktor_version")
    implementation("io.ktor:ktor-client-content-negotiation:$ktor_version")


    implementation("io.insert-koin:koin-ktor:3.5.6") // or latest stable
    implementation("io.insert-koin:koin-logger-slf4j:3.5.6")

    // Kotlin‑logging (nice DSL) + SLF4J API
    implementation("io.github.microutils:kotlin-logging-jvm:3.0.5")
    // Logback classic (SLF4J implementation)
    runtimeOnly("ch.qos.logback:logback-classic:1.5.13")

    implementation(platform("software.amazon.awssdk:bom:2.25.42"))
    // DynamoDB client
    implementation("software.amazon.awssdk:dynamodb")
    implementation("software.amazon.awssdk:kms")
    // Attachments bucket: presigned upload/download URLs + object metadata checks
    implementation("software.amazon.awssdk:s3")
    // Emails content reports through the support topic
    implementation("software.amazon.awssdk:sns")
    // Tells the keyword and vector index what changed
    implementation("software.amazon.awssdk:sqs")
    // Asks the index how a customer's items stand (admin panel)
    implementation("software.amazon.awssdk:lambda")
    // Core HTTP client (Netty works well in Ktor)
    implementation("software.amazon.awssdk:url-connection-client")

    implementation("io.ktor:ktor-server-auth-jvm:$ktor_version")
    implementation("io.ktor:ktor-server-auth-jwt-jvm:$ktor_version")

    // Voice session relay: client <-> proxy <-> retrieval-server WebSockets
    implementation("io.ktor:ktor-server-websockets:$ktor_version")
    implementation("io.ktor:ktor-client-websockets:$ktor_version")

    // ✅ Auth0 JWK
    implementation("com.auth0:jwks-rsa:0.22.1")
}

// Several classes read these from the environment at construction time;
// bridged here until config is injected via AppConfig.
val testEnvironment = mapOf(
    "RETRIEVAL_SERVER_URL" to "http://localhost:9999",
    "KMS_KEY_ID" to "test-key",
    "ATTACHMENTS_BUCKET" to "test-bucket",
    // Nobody's: a client without a login of its own takes this one before the shell's profile.
    "AWS_ACCESS_KEY_ID" to "test",
    "AWS_SECRET_ACCESS_KEY" to "test",
    "AWS_SESSION_TOKEN" to "",
)

// Tests that run only on request, never in `test`: "budget" times the
// Instructions Page budgets on DynamoDB Local, "walkthrough" runs
// scripts/instructions-walkthrough.py against the routes served locally, "heap"
// measures what reading a conversation takes of production's heap.
val onRequestTags = mapOf("budget" to "budgetTest", "walkthrough" to "walkthroughTest", "heap" to "heapTest")

// The tests stand in for the engine, whose hits the server itself reads in one place (service/IndexHits.kt).
tasks.compileTestKotlin { compilerOptions { optIn.add("com.genflowly.providers.UncheckedHits") } }

tasks.test {
    // One JVM runs every class, and MockK keeps what its mocks were called with. Out of memory, JUnit leaves out the classes still to run.
    maxHeapSize = "2g"
    useJUnitPlatform { excludeTags(*onRequestTags.keys.toTypedArray()) }
    // A CI run keeps only its log, so the log names each failed test and says why.
    testLogging {
        events(TestLogEvent.FAILED)
        exceptionFormat = TestExceptionFormat.FULL
    }
    // Gradle doesn't say that a suite itself failed, which leaves out the tests it had still to run.
    afterSuite(KotlinClosure2<TestDescriptor, TestResult, Unit>({ suite, result ->
        if (result.resultType == TestResult.ResultType.FAILURE && (result.failedTestCount == 0L || result.exceptions.isNotEmpty())) {
            logger.error("${suite.className ?: suite.name} FAILED itself, after ${result.testCount} tests: any it had still to run are left out")
            result.exceptions.forEach { logger.error(it.stackTraceToString()) }
        }
    }))
    environment(testEnvironment)
    // A test that hangs fails under its own name, before the CI step's limit ends the run without one.
    systemProperty("junit.jupiter.execution.timeout.testable.method.default", "5 m")
    providers.gradleProperty("heapServerOptions").orNull?.let { systemProperty("heapServerOptions", it) }
}

onRequestTags.forEach { (tag, taskName) ->
    tasks.register<Test>(taskName) {
        description = "Runs the tests tagged \"$tag\"."
        group = "verification"
        testClassesDirs = sourceSets["test"].output.classesDirs
        classpath = sourceSets["test"].runtimeClasspath
        useJUnitPlatform { includeTags(tag) }
        environment(testEnvironment)
        systemProperty("budget.ddbLatencyMs", providers.gradleProperty("ddbLatencyMs").getOrElse("0"))
        testLogging { showStandardStreams = true }
        outputs.upToDateWhen { false }
    }
}

