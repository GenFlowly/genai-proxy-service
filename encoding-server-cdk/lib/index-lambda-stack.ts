import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { STAGES } from '@genflowly/cdk-commons';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { RESOURCE_NAMES } from './constants';
import { indexNames } from './index-data-stack';

/** The proxy's tables, by the environment variable the Lambdas know each one by. */
export interface IndexTables {
    CONVERSATION_TABLE: string;
    MESSAGE_TABLE: string;
    CUSTOMER_MEMORY_TABLE: string;
    INSTRUCTIONS_TABLE: string;
    PARTS_TABLE: string;
    CUSTOMER_PREFERENCES_TABLE: string;
    CUSTOMER_API_KEY_TABLE: string;
    CUSTOMER_VECTOR_DB_CONFIG_TABLE: string;
    EMBEDDING_MODEL_REGISTRY_TABLE: string;
    AI_MODEL_CATALOG_TABLE: string;
    CUSTOMER_API_USAGE_TABLE: string;
    SYSTEM_API_KEYS_TABLE: string;
    SYSTEM_API_KEY_USAGE_TABLE: string;
}

export interface IndexLambdaStackProps extends cdk.StackProps {
    stage: STAGES;
    indexRepo: ecr.IRepository;
    imageTag: string;
    /** Another one for every deploy, so that each makes the tables that are missing. */
    deployId: string;
    eventsQueue: sqs.IQueue;
    eventsDeadLetterQueue: sqs.IQueue;
    embeddingQueueTable: dynamodb.ITable;
    tables: IndexTables;
    /** EMBEDDING_DEFAULT_MODELS as the proxy has it ("voyage=...,openai=..."); empty for the code's defaults. */
    embeddingDefaultModels: string;
    /** Minutes between two runs of each worker. */
    sweepIntervalMinutes: number;
    pollIntervalMinutes: number;
    embedIntervalMinutes: number;
    logRetention: logs.RetentionDays;
}

/** Indexer runs at once. Each has one connection to Postgres, which the pooler counts. */
export const INDEXER_CONCURRENCY = 5;
/** Below EVENTS_VISIBILITY of the queue: a message is not given out again while a run still works on it. */
export const INDEXER_TIMEOUT = cdk.Duration.minutes(3);

/** Answers of the status Lambda at once: an admin or two. It reads a customer's whole queue. */
export const STATUS_CONCURRENCY = 2;

/** What gets its vectors at once, and does not wait for a batch job: what is saved seldom and searched at once. */
const TYPE_MODES = 'instruction:sync,part:sync';

/** The write path of the unified index: the indexer on the index-events queue, the scheduled workers, the Lambda that makes the text index's tables, the one that tells how a customer's items stand, and the daily heartbeat of the vector databases. */
export class IndexLambdaStack extends cdk.Stack {
    public readonly indexerLambda: lambda.Function;
    public readonly workerLambdas: Record<'sweep' | 'poll' | 'embed', lambda.Function>;
    public readonly schemaLambda: lambda.Function;
    public readonly statusLambda: lambda.Function;
    public readonly heartbeatLambda: lambda.Function;

    constructor(scope: Construct, id: string, private readonly props: IndexLambdaStackProps) {
        super(scope, id, props);
        const names = indexNames(props.stage);

        this.schemaLambda = this.function('index-schema', 'handlers.index_schema_lambda.handler', {
            timeout: cdk.Duration.minutes(10),
            memorySize: 512,
            environment: { INDEX_POSTGRES_PARAMETER: names.postgresParameter },
        });
        const schema = this.runOnDeploy(this.schemaLambda);
        new cdk.CfnOutput(this, 'IndexSchemaResult', {
            value: schema.getAttString('result'),
            description: 'ready, or not_configured while the stage has no parameter with its Postgres',
        });

        // The queue's policy believes this role by its name.
        this.indexerLambda = this.function('index-events', 'handlers.index_events_lambda.handler', {
            role: this.namedRole('IndexerRole', names.indexerRole),
            timeout: INDEXER_TIMEOUT,
            memorySize: 1024,
            environment: { ...this.indexEnvironment(), INDEX_EVENTS_QUEUE_URL: props.eventsQueue.queueUrl },
        });
        this.grantIndex(this.indexerLambda);
        // A deleted customer's rows go in batches.
        this.indexerLambda.addToRolePolicy(new iam.PolicyStatement({
            actions: ['dynamodb:BatchWriteItem'],
            resources: [props.embeddingQueueTable.tableArn],
        }));
        // A reindex lists what a customer has.
        this.indexerLambda.addToRolePolicy(new iam.PolicyStatement({
            actions: ['dynamodb:Query'],
            resources: [
                ...[props.tables.CONVERSATION_TABLE, props.tables.MESSAGE_TABLE, props.tables.CUSTOMER_MEMORY_TABLE]
                    .map((table) => this.tableArn(table)),
                `${this.tableArn(props.tables.INSTRUCTIONS_TABLE)}/index/creatorIndexV2`,
                `${this.tableArn(props.tables.PARTS_TABLE)}/index/creatorIndex`,
            ],
        }));
        this.indexerLambda.addToRolePolicy(new iam.PolicyStatement({
            actions: ['sqs:SendMessage'],
            resources: [props.eventsQueue.queueArn],
        }));
        this.indexerLambda.addEventSource(new SqsEventSource(props.eventsQueue, {
            // An event that waits for its customer's vector database keeps no other one waiting with it.
            batchSize: 1,
            maxConcurrency: INDEXER_CONCURRENCY,
            reportBatchItemFailures: true,
        }));

        this.workerLambdas = {
            sweep: this.worker('sweep', props.sweepIntervalMinutes, {
                role: this.namedRole('SweepRole', names.sweepRole),
                environment: {
                    ...this.indexEnvironment(),
                    INDEX_EVENTS_QUEUE_URL: props.eventsQueue.queueUrl,
                    INDEX_EVENTS_DLQ_URL: props.eventsDeadLetterQueue.queueUrl,
                },
            }),
            poll: this.worker('poll', props.pollIntervalMinutes),
            embed: this.worker('embed', props.embedIntervalMinutes),
        };
        // Dead letters return by themselves (encoding-server/services/index_returns.py).
        this.workerLambdas.sweep.addToRolePolicy(new iam.PolicyStatement({
            actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage'],
            resources: [props.eventsDeadLetterQueue.queueArn],
        }));
        // It copies older vectors, and lists the customers who have a cluster (services/index_copy.py).
        this.workerLambdas.sweep.addToRolePolicy(new iam.PolicyStatement({
            actions: ['dynamodb:Scan'],
            resources: [this.tableArn(props.tables.CUSTOMER_VECTOR_DB_CONFIG_TABLE)],
        }));
        this.workerLambdas.sweep.addToRolePolicy(new iam.PolicyStatement({
            actions: ['sqs:SendMessage'],
            resources: [props.eventsQueue.queueArn],
        }));

        this.statusLambda = this.status(names.proxyUser);
        this.heartbeatLambda = this.heartbeat();

        // New code finds its tables made.
        for (const fn of [this.indexerLambda, ...Object.values(this.workerLambdas)]) {
            fn.node.addDependency(schema);
        }
    }

    private function(name: string, handler: string, options: Partial<lambda.DockerImageFunctionProps>): lambda.Function {
        const functionName = `${RESOURCE_NAMES.ENCODING_SERVICE}-${this.props.stage}-${name}-lambda`;
        return new lambda.DockerImageFunction(this, functionName, {
            functionName,
            code: lambda.DockerImageCode.fromEcr(this.props.indexRepo, { tagOrDigest: this.props.imageTag, cmd: [handler] }),
            architecture: lambda.Architecture.X86_64,
            logRetention: this.props.logRetention,
            ...options,
            environment: {
                APP_ENV: this.props.stage === STAGES.PROD ? 'production' : 'development',
                RAG_TEXT_INDEX: 'postgres',
                RAG_VECTORS: 'zilliz',
                RAG_RECORDS: 'dynamo',
                RAG_METRICS_HOST: 'lambda',
                RAG_POSTGRES_MAX_CONNECTIONS: '1',
                ...options.environment,
            },
        });
    }

    /** For a Lambda that the queue's policy believes by the name of its role. */
    private namedRole(id: string, roleName: string): iam.Role {
        return new iam.Role(this, id, {
            roleName,
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
        });
    }

    private tableArn(table: string): string {
        return this.formatArn({ service: 'dynamodb', resource: 'table', resourceName: table });
    }

    private indexEnvironment(): Record<string, string> {
        return {
            ...this.props.tables,
            EMBEDDING_QUEUE_TABLE: this.props.embeddingQueueTable.tableName,
            INDEX_POSTGRES_PARAMETER: indexNames(this.props.stage).postgresParameter,
            SEALING_KMS_KEY_ID: cdk.Fn.importValue('SealingKMSKeyArn'),
            EMBEDDING_DEFAULT_MODELS: this.props.embeddingDefaultModels,
            RAG_TYPE_MODES: TYPE_MODES,
            RAG_TIKTOKEN_CACHE_DIR: '/opt/tiktoken_cache',
            RAG_SWEEP_INTERVAL_MIN: String(this.props.sweepIntervalMinutes),
            RAG_POLL_INTERVAL_MIN: String(this.props.pollIntervalMinutes),
        };
    }

    /**
     * A scheduled run. Never two at once: they would pay for the same vectors twice, and could store an
     * item twice. A run that finds the one before it still going is dropped, and nothing is run again:
     * the next one takes what is left.
     */
    private worker(name: 'sweep' | 'poll' | 'embed', everyMinutes: number, more: Partial<lambda.DockerImageFunctionProps> = {}): lambda.Function {
        const fn = this.function(`index-${name}`, `handlers.index_workers_lambda.${name}`, {
            timeout: cdk.Duration.minutes(15),
            memorySize: 2048,
            reservedConcurrentExecutions: 1,
            retryAttempts: 0,
            maxEventAge: cdk.Duration.minutes(1),
            environment: this.indexEnvironment(),
            ...more,
        });
        this.grantIndex(fn);
        new events.Rule(this, `Index-${name}-schedule`, {
            ruleName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${this.props.stage}-index-${name}`,
            schedule: events.Schedule.rate(cdk.Duration.minutes(everyMinutes)),
            targets: [new targets.LambdaFunction(fn, { retryAttempts: 0, maxEventAge: cdk.Duration.minutes(1) })],
        });
        return fn;
    }

    /**
     * Counts and times of one customer's items, for the admin panel. Only the proxy's identity may call it,
     * by its name; it has no route and no URL, and the proxy lets admins ask only.
     */
    private status(proxyUser: string): lambda.Function {
        const { embeddingQueueTable } = this.props;
        const fn = this.function('index-status', 'handlers.index_status_lambda.handler', {
            timeout: cdk.Duration.seconds(30),
            memorySize: 512,
            reservedConcurrentExecutions: STATUS_CONCURRENCY,
            environment: { EMBEDDING_QUEUE_TABLE: embeddingQueueTable.tableName, RAG_TYPE_MODES: TYPE_MODES },
        });
        fn.addToRolePolicy(new iam.PolicyStatement({
            actions: ['dynamodb:GetItem', 'dynamodb:Query'],
            resources: [embeddingQueueTable.tableArn],
        }));
        fn.addPermission('Proxy', {
            principal: new iam.ArnPrincipal(this.formatArn({ service: 'iam', region: '', resource: 'user', resourceName: proxyUser })),
        });
        return fn;
    }

    /**
     * One real read a day against every customer's own cluster and every platform cluster, whose capacity it
     * records: Zilliz suspends a free cluster after seven days without one. It lists the customers who have
     * a cluster, which only the sweep may besides.
     */
    private heartbeat(): lambda.Function {
        const { tables } = this.props;
        const fn = this.function('index-heartbeat', 'handlers.zilliz_heartbeat_lambda.handler', {
            timeout: cdk.Duration.minutes(15),
            memorySize: 512,
            environment: {
                CUSTOMER_VECTOR_DB_CONFIG_TABLE: tables.CUSTOMER_VECTOR_DB_CONFIG_TABLE,
                SYSTEM_API_KEYS_TABLE: tables.SYSTEM_API_KEYS_TABLE,
                SEALING_KMS_KEY_ID: cdk.Fn.importValue('SealingKMSKeyArn'),
            },
        });
        const allow = (actions: string[], resources: string[]) =>
            fn.addToRolePolicy(new iam.PolicyStatement({ actions, resources }));
        allow(['dynamodb:Scan', 'dynamodb:GetItem'], [this.tableArn(tables.CUSTOMER_VECTOR_DB_CONFIG_TABLE)]);
        allow(['dynamodb:Query'], [`${this.tableArn(tables.SYSTEM_API_KEYS_TABLE)}/index/kindIndex`]);
        allow(['dynamodb:UpdateItem'], [this.tableArn(tables.SYSTEM_API_KEYS_TABLE)]);
        allow(['kms:Decrypt'], [cdk.Fn.importValue('KMSKeyArn'), cdk.Fn.importValue('SealingKMSKeyArn')]);
        new events.Rule(this, 'Index-heartbeat-schedule', {
            ruleName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${this.props.stage}-index-heartbeat`,
            schedule: events.Schedule.rate(cdk.Duration.days(1)),
            targets: [new targets.LambdaFunction(fn)],
        });
        return fn;
    }

    /** What encoding_library's pipeline asks of AWS (encoding-server/tests/fixtures/index_aws_calls.json), by table and action. */
    private grantIndex(fn: lambda.Function): void {
        const { tables, embeddingQueueTable } = this.props;
        const allow = (actions: string[], resources: string[]) =>
            fn.addToRolePolicy(new iam.PolicyStatement({ actions, resources }));
        const arn = (table: string) => this.tableArn(table);

        allow(['dynamodb:GetItem'], [
            tables.CONVERSATION_TABLE, tables.MESSAGE_TABLE, tables.CUSTOMER_MEMORY_TABLE,
            tables.CUSTOMER_PREFERENCES_TABLE, tables.CUSTOMER_API_KEY_TABLE, tables.CUSTOMER_VECTOR_DB_CONFIG_TABLE,
            tables.EMBEDDING_MODEL_REGISTRY_TABLE, tables.AI_MODEL_CATALOG_TABLE,
        ].map(arn));
        // The latest version of an instruction or a part; and the platform clusters, for the vectors a
        // customer left on one before they connected their own.
        allow(['dynamodb:Query'], [
            arn(tables.INSTRUCTIONS_TABLE), arn(tables.PARTS_TABLE), `${arn(tables.SYSTEM_API_KEYS_TABLE)}/index/kindIndex`,
        ]);
        allow(['dynamodb:UpdateItem'], [arn(tables.CUSTOMER_API_USAGE_TABLE), arn(tables.SYSTEM_API_KEY_USAGE_TABLE)]);

        allow(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:Query'],
            [embeddingQueueTable.tableArn]);
        allow(['dynamodb:Query'], ['queue-index', 'job-index'].map((index) => `${embeddingQueueTable.tableArn}/index/${index}`));

        // The keys and cluster addresses the proxy stored (KmsStack of genai-proxy-server-cdk), and those sealed on a device.
        allow(['kms:Decrypt'], [cdk.Fn.importValue('KMSKeyArn'), cdk.Fn.importValue('SealingKMSKeyArn')]);
        this.grantPostgresParameter(fn);
    }

    /** The one parameter, and the key it is encrypted with (KmsStack of genai-proxy-server-cdk) for nothing but that. */
    private grantPostgresParameter(fn: lambda.Function): void {
        const parameter = this.formatArn({
            service: 'ssm', resource: 'parameter', resourceName: indexNames(this.props.stage).postgresParameter.slice(1),
        });
        fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: [parameter] }));
        fn.addToRolePolicy(new iam.PolicyStatement({
            actions: ['kms:Decrypt'],
            resources: [cdk.Fn.importValue('KMSKeyArn')],
            conditions: { StringEquals: { 'kms:EncryptionContext:PARAMETER_ARN': parameter } },
        }));
    }

    /**
     * Runs the schema Lambda on every deploy, before the others get their new code. It has no other caller.
     * Without the parameter the deploy goes on and there is no index yet (encoding-server/postgres/README.md).
     */
    private runOnDeploy(fn: lambda.Function): cdk.CustomResource {
        this.grantPostgresParameter(fn);
        // Whether this very stack is rolling back.
        fn.addToRolePolicy(new iam.PolicyStatement({
            actions: ['cloudformation:DescribeStacks'],
            resources: [this.formatArn({ service: 'cloudformation', resource: 'stack', resourceName: `${this.stackName}/*` })],
        }));
        const provider = new cr.Provider(this, 'IndexSchemaProvider', {
            onEventHandler: fn,
            logGroup: new logs.LogGroup(this, 'IndexSchemaProviderLogs', {
                retention: this.props.logRetention,
                removalPolicy: cdk.RemovalPolicy.DESTROY,
            }),
        });
        return new cdk.CustomResource(this, 'IndexSchema', {
            serviceToken: provider.serviceToken,
            resourceType: 'Custom::IndexSchema',
            serviceTimeout: cdk.Duration.minutes(15),
            properties: { image: this.props.imageTag, deploy: this.props.deployId },
        });
    }
}
