import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { STAGES } from '@genflowly/cdk-commons';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { RESOURCE_NAMES } from './constants';
import { ALERTS_TOPIC_ID, alertsTopicName, indexAlarm } from './index-alarms';

/** The names other stacks, the proxy's CDK app and the runbook know these resources by. */
export const indexNames = (stage: STAGES) => ({
    eventsQueue: `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-index-events`,
    eventsDeadLetterQueue: `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-index-events-dlq`,
    embeddingQueueTable: `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-embedding-queue`,
    // The text index's address and password (encoding-server/postgres/README.md): of the role that owns
    // the tables, and of the one that reads and writes them.
    postgresOwnerSecret: `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-index-postgres-owner`,
    postgresWriterSecret: `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-index-postgres-writer`,
    indexerRole: `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-index-events-role`,
    sweepRole: `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-index-sweep-role`,
    // The proxy's Fly.io identity (genai-proxy-server-cdk FlyioIamStack, FlyioServiceUser).
    proxyUser: `gen-ai-proxy-service-${stage}-flyio-user`,
});

/** Longer than the indexer's own time limit, so a message is not given to a second run while the first works on it. */
export const EVENTS_VISIBILITY = cdk.Duration.minutes(5);
/** As the indexer counts them (MAX_TRIES of handlers/index_events_lambda.py). */
export const EVENTS_MAX_RECEIVES = 5;

export interface IndexDataStackProps extends cdk.StackProps {
    stage: STAGES;
    /** Comma-separated addresses the alarms are mailed to. Each has to be confirmed from the mail AWS sends. */
    alertEmails: string;
}

/** What the index's write path keeps: the events waiting to be handled, the items waiting for their vectors, and where its Postgres is. */
export class IndexDataStack extends cdk.Stack {
    public readonly eventsQueue: sqs.Queue;
    public readonly eventsDeadLetterQueue: sqs.Queue;
    public readonly embeddingQueueTable: dynamodb.Table;
    public readonly postgresOwnerSecret: secretsmanager.ISecret;
    public readonly postgresWriterSecret: secretsmanager.ISecret;

    constructor(scope: Construct, id: string, props: IndexDataStackProps) {
        super(scope, id, props);
        const names = indexNames(props.stage);

        const alerts = new sns.Topic(this, ALERTS_TOPIC_ID, { topicName: alertsTopicName(props.stage) });
        // A deploy logs the names of the resources: none may be made of an address.
        const addresses = props.alertEmails.split(',').map((address) => address.trim()).filter(Boolean);
        addresses.forEach((endpoint, n) => new sns.Subscription(this, `AlertsEmail${n}`, {
            topic: alerts, protocol: sns.SubscriptionProtocol.EMAIL, endpoint,
        }));

        // The schema of encoding-library's adapters/dynamo_pending.py. The local index cannot be added
        // later. A waiting item is deleted when it is embedded and never expires: only the row of a
        // customer's deletion (encoding-server/services/index_progress.py) has an expiresAt.
        this.embeddingQueueTable = new dynamodb.Table(this, 'EmbeddingQueueTable', {
            tableName: names.embeddingQueueTable,
            partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
            sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
            timeToLiveAttribute: 'expiresAt',
            billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
            encryption: dynamodb.TableEncryption.AWS_MANAGED,
            pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true, recoveryPeriodInDays: 35 },
            deletionProtection: true,
            removalPolicy: cdk.RemovalPolicy.RETAIN,
        });
        this.embeddingQueueTable.addGlobalSecondaryIndex({
            indexName: 'queue-index',
            partitionKey: { name: 'queue', type: dynamodb.AttributeType.STRING },
            sortKey: { name: 'turn', type: dynamodb.AttributeType.STRING },
            projectionType: dynamodb.ProjectionType.ALL,
        });
        this.embeddingQueueTable.addLocalSecondaryIndex({
            indexName: 'job-index',
            sortKey: { name: 'jobId', type: dynamodb.AttributeType.STRING },
            projectionType: dynamodb.ProjectionType.ALL,
        });

        this.eventsDeadLetterQueue = new sqs.Queue(this, 'IndexEventsDeadLetterQueue', {
            queueName: names.eventsDeadLetterQueue,
            retentionPeriod: cdk.Duration.days(14),
            encryption: sqs.QueueEncryption.KMS_MANAGED,
            enforceSSL: true,
        });
        this.eventsQueue = new sqs.Queue(this, 'IndexEventsQueue', {
            queueName: names.eventsQueue,
            visibilityTimeout: EVENTS_VISIBILITY,
            retentionPeriod: cdk.Duration.days(14),
            encryption: sqs.QueueEncryption.KMS_MANAGED,
            enforceSSL: true,
            deadLetterQueue: { queue: this.eventsDeadLetterQueue, maxReceiveCount: EVENTS_MAX_RECEIVES },
        });

        // An event's customer id is believed because of who may send: these identities, whatever another
        // identity's own policies allow. SQS itself moves messages to the dead letter queue.
        const iamArn = (resource: string, resourceName: string) =>
            this.formatArn({ service: 'iam', region: '', resource, resourceName });
        this.denySendUnless(this.eventsQueue, [
            iamArn('user', names.proxyUser),
            iamArn('role', names.indexerRole),
            // It returns the dead letters (encoding-server/services/index_returns.py).
            iamArn('role', names.sweepRole),
        ]);
        this.denySendUnless(this.eventsDeadLetterQueue, []);
        indexAlarm(this, props.stage, 'IndexEventsDlqNotEmptyAlarm', {
            alarmName: `${names.eventsDeadLetterQueue}-not-empty`,
            alarmDescription: 'Index events failed five times. Fix the cause: they return by themselves, after a wait that grows from six hours, until they are two weeks old. One that is not readable stays.',
            metric: this.eventsDeadLetterQueue.metricApproximateNumberOfMessagesVisible({
                period: cdk.Duration.minutes(5), statistic: 'Maximum',
            }),
        });
        // The second pass of a deletion waits 15 minutes by design, and its age may count from when it was
        // sent. So the age counts only while messages stood ready through the whole period.
        indexAlarm(this, props.stage, 'IndexEventsTooOldAlarm', {
            alarmName: `${names.eventsQueue}-too-old`,
            alarmDescription: 'An index event has waited for more than ten minutes: new items are not searchable.',
            metric: new cloudwatch.MathExpression({
                expression: 'IF(ready > 0, age, 0)',
                label: 'Age of the oldest event while events stand ready',
                period: cdk.Duration.minutes(5),
                usingMetrics: {
                    ready: this.eventsQueue.metricApproximateNumberOfMessagesVisible({ statistic: 'Minimum' }),
                    age: this.eventsQueue.metricApproximateAgeOfOldestMessage({ statistic: 'Maximum' }),
                },
            }),
            threshold: cdk.Duration.minutes(10).toSeconds(),
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        });

        this.postgresOwnerSecret = this.emptySecret('IndexPostgresOwnerSecret', names.postgresOwnerSecret,
            'Postgres address of rag_owner, for the Lambda that makes the text index\'s tables');
        this.postgresWriterSecret = this.emptySecret('IndexPostgresWriterSecret', names.postgresWriterSecret,
            'Postgres address of rag_writer, for the Lambdas that write the text index');

        new cdk.CfnOutput(this, 'IndexEventsQueueUrl', {
            value: this.eventsQueue.queueUrl,
            description: 'Where the proxy publishes index events',
        });
    }

    private denySendUnless(queue: sqs.Queue, senders: string[]): void {
        queue.addToResourcePolicy(new iam.PolicyStatement({
            sid: 'OnlyTheseMaySend',
            effect: iam.Effect.DENY,
            principals: [new iam.AnyPrincipal()],
            actions: ['sqs:SendMessage'],
            resources: [queue.queueArn],
            ...(senders.length > 0 && { conditions: { ArnNotEquals: { 'aws:PrincipalArn': senders } } }),
        }));
    }

    /**
     * A secret without a value, which the owner puts in by hand. The template never holds one, and no
     * deploy changes it: neither SecretString nor GenerateSecretString may ever be set here.
     */
    private emptySecret(id: string, secretName: string, description: string): secretsmanager.ISecret {
        const secret = new secretsmanager.CfnSecret(this, id, { name: secretName, description });
        secret.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE);
        return secretsmanager.Secret.fromSecretCompleteArn(this, `${id}Reference`, secret.ref);
    }
}
