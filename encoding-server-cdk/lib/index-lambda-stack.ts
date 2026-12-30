import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { STAGES } from '@genflowly/cdk-commons';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { RESOURCE_NAMES } from './constants';
import { IndexAlarmProps, METRICS_NAMESPACE, indexAlarm, pointsOf } from './index-alarms';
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
    eventsQueue: sqs.IQueue;
    eventsDeadLetterQueue: sqs.IQueue;
    embeddingQueueTable: dynamodb.ITable;
    postgresOwnerSecret: secretsmanager.ISecret;
    postgresWriterSecret: secretsmanager.ISecret;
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
            environment: { INDEX_POSTGRES_SECRET_ID: props.postgresOwnerSecret.secretArn },
        });
        const schema = this.runOnDeploy(this.schemaLambda);
        new cdk.CfnOutput(this, 'IndexSchemaResult', {
            value: schema.getAttString('result'),
            description: 'ready, or not_configured while the owner\'s secret has no value',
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

        this.runAlarms('index-schema', this.schemaLambda);
        this.runAlarms('index-events', this.indexerLambda);
        this.runAlarms('index-sweep', this.workerLambdas.sweep, props.sweepIntervalMinutes);
        this.runAlarms('index-poll', this.workerLambdas.poll, props.pollIntervalMinutes);
        this.runAlarms('index-embed', this.workerLambdas.embed, props.embedIntervalMinutes);
        this.runAlarms('index-status', this.statusLambda, 0, 'Whoever asked for the state of a customer\'s index had no answer.');
        this.runAlarms('index-heartbeat', this.heartbeatLambda, 0, 'The next one is tomorrow; Zilliz suspends a free cluster after seven days without one.');
        // The names the runs count themselves by.
        this.workerAlarm('index-sweep', 'sweep');
        this.workerAlarm('index-poll', 'poll');
        this.workerAlarm('index-embed', 'embed_pending');
        this.workAlarms();
    }

    /**
     * A failed run and one that was cut off at its time limit, for one Lambda. The alarm of a scheduled one
     * lasts from one run to the next, so that it is one alarm while every run fails.
     */
    private runAlarms(name: string, fn: lambda.Function, everyMinutes = 0, then = 'The next one goes on where it stopped.'): void {
        const period = cdk.Duration.minutes(5);
        const alarmName = `${RESOURCE_NAMES.ENCODING_SERVICE}-${this.props.stage}-${name}`;
        const quietPeriods = Math.ceil(everyMinutes / period.toMinutes()) + 1;
        indexAlarm(this, this.props.stage, `${name}-failed`, {
            alarmName: `${alarmName}-failed`,
            alarmDescription: `A run of ${name} failed. ${then} The cause is in its log as a code.`,
            metric: fn.metricErrors({ period, statistic: 'Sum' }),
            quietPeriods,
        });
        indexAlarm(this, this.props.stage, `${name}-timeout`, {
            alarmName: `${alarmName}-timeout`,
            alarmDescription: `A run of ${name} was cut off at its time limit, and wrote no reason. Something it waited for has no time limit of its own.`,
            metric: fn.metricDuration({ period, statistic: 'Maximum' }),
            threshold: fn.timeout!.toMilliseconds() - 1000,
            quietPeriods,
        });
    }

    /**
     * Three hours in which no run of a worker got through what there was: it does not start, or every run fails or
     * is stopped at its deadline. A new alarm has no data yet and is on until the first run.
     */
    private workerAlarm(name: string, operation: string): void {
        const runs = (result: string) => new cloudwatch.Metric({
            namespace: METRICS_NAMESPACE, metricName: 'index_worker_runs_total',
            dimensionsMap: { operation, result, service: 'encoding-server' }, statistic: 'Sum',
        });
        indexAlarm(this, this.props.stage, `${name}-not-through`, {
            alarmName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${this.props.stage}-${name}-not-through`,
            alarmDescription: `For three hours no run of ${name} got through its work. It does not start, or each run fails or is stopped at its deadline while more comes in.`,
            metric: new cloudwatch.MathExpression({
                // Without a Postgres there is nothing to do, and that is no failure.
                expression: 'FILL(done, 0) + FILL(idle, 0)',
                label: `Runs of ${name} that got through`,
                usingMetrics: { done: runs('done'), idle: runs('not_configured') },
                period: cdk.Duration.hours(1),
            }),
            threshold: 1,
            comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
            quietPeriods: 3,
            breaches: 3,
            missingIsBreaching: true,
        });
    }

    /** What the runs count themselves (encoding-server/development.md has the metrics). */
    private workAlarms(): void {
        const alarm = (name: string, metric: cloudwatch.IMetric, alarmDescription: string, when: Partial<IndexAlarmProps> = {}) =>
            indexAlarm(this, this.props.stage, name, {
                alarmName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${this.props.stage}-${name}`, alarmDescription, metric, ...when,
            });
        alarm('index-event-dead', pointsOf('index_events_dead_total', ['source', 'service']),
            'An index event failed five times, and the cause is ours. It is in the dead letter queue and returns by itself: fix the cause.');
        alarm('index-event-dead-customer', pointsOf('index_events_dead_total', ['source', 'customer']),
            'An index event failed five times at the customer\'s own vector database or vendor. It is in the dead letter queue and returns by itself, until it is two weeks old.');
        alarm('index-items-parked', pointsOf('rag_items_parked_total'),
            'Items were given up after eight tries and have no vectors. Their `code` says why; saving one again, or queue-missing, tries it anew.');
        alarm('index-customer-on-hold', pointsOf('index_long_holds_total'),
            'For hours nothing has worked for one customer: their vector database, their vendor or their key. Their new items are found by words only. `code` says why.');
        alarm('index-model-unknown', pointsOf('rag_adapter_errors_total', ['code', 'unknown_model']),
            'A customer embeds with a model that EmbeddingModelRegistry does not have. Their items are found by words only and wait: add the model\'s row, with dims and maxTokens.');
        alarm('index-batch-off', pointsOf('rag_adapter_errors_total', ['operation', 'batch_off']),
            'Nothing could read the results of a model\'s batch jobs, so none are sent for a day. Its items get their vectors without one, at the full price.');
        // A bad moment is counted by each run that meets it, for every customer it was about to serve: it is how long it
        // lasts that tells, not how many. The sweep may be the only one to meet it.
        alarm('index-settings-unreadable',
            pointsOf('index_settings_unreadable_total', ['source', 'service'], cdk.Duration.minutes(this.props.sweepIntervalMinutes)),
            'Sweep after sweep customers\' settings, keys or vector database addresses cannot be read or decrypted: KMS or a table refuses. Their items wait, and no run fails for it.',
            { quietPeriods: 4, breaches: 3 });
        // An item that waits for a yes or a no asks about once an hour: three hours keep it one alarm, and one mail.
        alarm('index-settings-broken', pointsOf('index_settings_unreadable_total', ['source', 'customer'], cdk.Duration.hours(1)),
            'What is stored for a customer can never be read: a key that is not decrypted, or an "Index my chats" that is no yes and no no. Their items wait until they set it again. `code` says which.',
            { quietPeriods: 3 });
        alarm('index-deletion-unattended', pointsOf('index_deletions_unattended_total', undefined, cdk.Duration.hours(1)),
            'The deletion of a customer is open, and the proxy has not sent it again for two days. Something of theirs may be left for good.',
            { quietPeriods: 3 });
        alarm('index-vendor-jobs-left', pointsOf('index_vendor_jobs_left_total'),
            'A deleted customer\'s batch jobs are left at a vendor, with their texts: no stored key can delete them. The vendor deletes them after 30 days.');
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
            INDEX_POSTGRES_SECRET_ID: this.props.postgresWriterSecret.secretArn,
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
        const { tables, embeddingQueueTable, postgresWriterSecret } = this.props;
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
        allow(['secretsmanager:GetSecretValue'], [postgresWriterSecret.secretArn]);
    }

    /**
     * Runs the schema Lambda once per deploy of a new image, before the others get their new code. It is the
     * only one that may read the owner's secret, and has no other caller. Without a value in that secret
     * the deploy goes on and there is no index yet (encoding-server/postgres/README.md).
     */
    private runOnDeploy(fn: lambda.Function): cdk.CustomResource {
        fn.addToRolePolicy(new iam.PolicyStatement({
            actions: ['secretsmanager:GetSecretValue'],
            resources: [this.props.postgresOwnerSecret.secretArn],
        }));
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
            properties: { image: this.props.imageTag },
        });
    }
}
