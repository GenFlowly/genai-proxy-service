package com.genflowly.contract

import com.genflowly.config.IndexedWrites
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.testcontainers.containers.GenericContainer
import org.testcontainers.utility.DockerImageName
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.core.client.config.ClientOverrideConfiguration
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeDefinition
import software.amazon.awssdk.services.dynamodb.model.BillingMode
import software.amazon.awssdk.services.dynamodb.model.CreateTableRequest
import software.amazon.awssdk.services.dynamodb.model.GlobalSecondaryIndex
import software.amazon.awssdk.services.dynamodb.model.KeySchemaElement
import software.amazon.awssdk.services.dynamodb.model.Projection
import software.amazon.awssdk.services.dynamodb.model.ResourceNotFoundException
import software.amazon.awssdk.services.dynamodb.model.TimeToLiveSpecification
import java.net.URI

/**
 * DynamoDB Local in Docker (Testcontainers), shared by every contract test in
 * the JVM, with tables created from `ddb-schema.json`: the key schemas, GSIs
 * and TTL attributes exported from the CDK stack (`npm run ddb-schema` in
 * genai-proxy-server-cdk; CI fails when the file is stale). Repositories run
 * against real key conditions and index projections instead of mocks.
 *
 * Without a Docker daemon the container fails to start and every contract
 * test fails with Testcontainers' "Could not find a valid Docker
 * environment"; the suite never skips.
 *
 * It keeps every table in memory for as long as the JVM runs: tests that store
 * tens of megabytes have a [LocalDatabase] of their own.
 *
 * Usage: call [recreate] with the tables a test touches in its setup, then
 * hand [client] to the repository under test.
 */
object DynamoDbLocal : LocalDatabase(storage = listOf("-inMemory")) {
    const val IMAGE = "amazon/dynamodb-local:3.3.2"
}

/** One DynamoDB Local, started by its first use, that keeps its tables as [storage] tells it to. [memoryMb] is all the memory it may take. */
abstract class LocalDatabase(private val storage: List<String>, private val memoryMb: Int? = null) {
    private class Container : GenericContainer<Container>(DockerImageName.parse(DynamoDbLocal.IMAGE))

    private val started = lazy {
        val heap = memoryMb?.let { listOf("-Xmx${it / 2}m") }.orEmpty()
        Container()
            .withExposedPorts(PORT)
            .withCommand(*(heap + listOf("-jar", "DynamoDBLocal.jar", "-sharedDb") + storage).toTypedArray())
            .withCreateContainerCmdModifier { command ->
                memoryMb?.let { it * 1024L * 1024 }?.let { command.hostConfig?.withMemory(it)?.withMemorySwap(it) }
            }
            .also { it.start() }
    }
    private val container: Container by started

    val endpoint: String get() = "http://${container.host}:${container.getMappedPort(PORT)}"

    val client: DynamoDbClient by lazy { clientWith { } }

    /** Another client of the same tables, as a second server has, configured by [override]. */
    fun clientWith(override: (ClientOverrideConfiguration.Builder) -> Unit): DynamoDbClient =
        DynamoDbClient.builder()
            .endpointOverride(URI.create(endpoint))
            .region(Region.US_EAST_1)
            .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("local", "local")))
            .overrideConfiguration {
                it.addExecutionInterceptor(IndexedWrites(saved = {}, undeclared = ::refuseFromTheServer))
                override(it)
            }
            .build()

    /**
     * A repository that saves or deletes an indexed item in a way the index doesn't hear of fails every contract test that
     * goes that way: say whose the rows are, or that a deletion job tells of them ([com.genflowly.config.IndexWrite]).
     * What a test itself arranges in a table is no such write.
     */
    private fun refuseFromTheServer(table: String) {
        val byTheServer = Thread.currentThread().stackTrace.any { it.className.startsWith("com.genflowly.repository.") }
        check(!byTheServer) { "The index doesn't hear of this write to $table" }
    }

    /** Every table the CDK stack defines, by table name. */
    val schema: Map<String, TableSchema> get() = SCHEMA

    /** Ends the container, if it was started, and everything stored in it. */
    protected fun stop() {
        if (started.isInitialized()) container.stop()
    }

    private companion object {
        const val PORT = 8000

        val SCHEMA: Map<String, TableSchema> by lazy {
            val text = DynamoDbLocal::class.java.getResource("/ddb-schema.json")?.readText()
                ?: error("ddb-schema.json is missing from the test resources")
            Json.decodeFromString<SchemaFile>(text).tables.associateBy { it.tableName }
        }
    }

    /** Drops [tableNames] where they exist and creates them empty from [schema]. */
    fun recreate(vararg tableNames: String) {
        tableNames.forEach { name ->
            val table = schema[name] ?: error("$name is not in ddb-schema.json")
            try {
                client.deleteTable { it.tableName(name) }
            } catch (_: ResourceNotFoundException) {
            }
            client.createTable(table.toCreateTableRequest())
            client.waiter().waitUntilTableExists { it.tableName(name) }
            table.timeToLiveAttribute?.let { attribute ->
                client.updateTimeToLive {
                    it.tableName(name).timeToLiveSpecification(
                        TimeToLiveSpecification.builder().attributeName(attribute).enabled(true).build()
                    )
                }
            }
        }
    }
}

@Serializable
private data class SchemaFile(val tables: List<TableSchema>)

@Serializable
data class TableSchema(
    @SerialName("TableName") val tableName: String,
    @SerialName("AttributeDefinitions") val attributeDefinitions: List<AttributeSchema>,
    @SerialName("KeySchema") val keySchema: List<KeySchema>,
    @SerialName("GlobalSecondaryIndexes") val globalSecondaryIndexes: List<IndexSchema> = emptyList(),
    @SerialName("TimeToLiveAttribute") val timeToLiveAttribute: String? = null,
) {
    fun index(name: String): IndexSchema =
        globalSecondaryIndexes.firstOrNull { it.indexName == name } ?: error("$tableName has no index $name")

    fun toCreateTableRequest(): CreateTableRequest {
        val builder = CreateTableRequest.builder()
            .tableName(tableName)
            .billingMode(BillingMode.PAY_PER_REQUEST)
            .attributeDefinitions(attributeDefinitions.map {
                AttributeDefinition.builder().attributeName(it.attributeName).attributeType(it.attributeType).build()
            })
            .keySchema(keySchema.map { it.toElement() })
        if (globalSecondaryIndexes.isNotEmpty()) {
            builder.globalSecondaryIndexes(globalSecondaryIndexes.map { index ->
                GlobalSecondaryIndex.builder()
                    .indexName(index.indexName)
                    .keySchema(index.keySchema.map { it.toElement() })
                    .projection(
                        Projection.builder()
                            .projectionType(index.projection.projectionType)
                            .apply { index.projection.nonKeyAttributes?.let { nonKeyAttributes(it) } }
                            .build()
                    )
                    .build()
            })
        }
        return builder.build()
    }
}

@Serializable
data class AttributeSchema(
    @SerialName("AttributeName") val attributeName: String,
    @SerialName("AttributeType") val attributeType: String,
)

@Serializable
data class KeySchema(
    @SerialName("AttributeName") val attributeName: String,
    @SerialName("KeyType") val keyType: String,
) {
    fun toElement(): KeySchemaElement = KeySchemaElement.builder().attributeName(attributeName).keyType(keyType).build()
}

@Serializable
data class IndexSchema(
    @SerialName("IndexName") val indexName: String,
    @SerialName("KeySchema") val keySchema: List<KeySchema>,
    @SerialName("Projection") val projection: ProjectionSchema,
)

@Serializable
data class ProjectionSchema(
    @SerialName("ProjectionType") val projectionType: String,
    @SerialName("NonKeyAttributes") val nonKeyAttributes: List<String>? = null,
)
