import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { STAGES } from '@genflowly/cdk-commons';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { RESOURCE_NAMES } from './constants';

/** The names other stacks, the proxy's CDK app and the runbook know these resources by. */
export const indexNames = (stage: STAGES) => ({
    eventsQueue: `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-index-events`,
    eventsDeadLetterQueue: `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-index-events-dlq`,
    embeddingQueueTable: `${RESOURCE_NAMES.ENCODING_SERVICE}-${stage}-embedding-queue`,
    // The SSM parameter with the text index's address and password. A person makes it (encoding-server/postgres/README.md):
    // CloudFormation makes no SecureString, and its value is nobody's to put into a template.
    postgresParameter: `/${RESOURCE_NAMES.ENCODING_SERVICE}/${stage}/index-postgres`,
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
}

/** What the index's write path keeps: the events waiting to be handled and the items waiting for their vectors. */
export class IndexDataStack extends cdk.Stack {
    public readonly eventsQueue: sqs.Queue;
    public readonly eventsDeadLetterQueue: sqs.Queue;
    public readonly embeddingQueueTable: dynamodb.Table;

    constructor(scope: Construct, id: string, props: IndexDataStackProps) {
        super(scope, id, props);
        const names = indexNames(props.stage);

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
}
