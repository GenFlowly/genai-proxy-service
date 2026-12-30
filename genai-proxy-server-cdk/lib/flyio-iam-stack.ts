import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { ITable } from 'aws-cdk-lib/aws-dynamodb';
import { IKey } from 'aws-cdk-lib/aws-kms';
import { IBucket } from 'aws-cdk-lib/aws-s3';
import { RESOURCE_NAMES } from './constants';
import { FlySecrets, flySecretNames } from './fly-secrets';
import { deployRoleName } from './github-oidc-stack';
import { STAGES } from '@genflowly/cdk-commons';

// IAM caps a managed policy at 6,144 characters; see FlyioDynamoDbAccess below.
const DYNAMODB_TABLES_PER_POLICY = 40;

// Tables deleted from AWS whose entries stay in the DynamoDB stack's list only to hold their
// place in the grant groups below. They get no grant: a table created later under the same
// name would otherwise inherit read/write for both Fly apps.
const DELETED_TABLES = new Set(['SystemVendorApiKeys']);

export const ADMIN_AUDIT_LOG_TABLE = 'AdminAuditLog';

// Each Fly user holds one access key per generation listed for its stage, and Parameter Store
// carries the newest one. A rotation takes two deploys so the apps never hold a deleted
// key: first add a generation (the apps move to its key while the old key still works), then
// drop the old generation. Generation 1 is CloudFormation's own access key; from 2 on
// lambda/fly_secrets makes them.
const LAST_CLOUDFORMATION_GENERATION = 1;
export const FLY_ACCESS_KEY_GENERATIONS: Record<STAGES, number[]> = {
    [STAGES.BETA]: [1, 2],
    [STAGES.GAMMA]: [1, 2],
    [STAGES.PROD]: [1, 2],
};

export interface FlyioIamStackProps extends cdk.StackProps {
    stage: STAGES;
    dynamoDbTableList: ITable[];
    kmsKey: IKey;
    sealingKey: IKey;
    attachmentsBucket: IBucket;
    desktopReleasesBucket: IBucket;
    /** Defaults to FLY_ACCESS_KEY_GENERATIONS for the stage. */
    accessKeyGenerations?: number[];
}

export class FlyioIamStack extends cdk.Stack {
    constructor(scope: Construct, id: string, props: FlyioIamStackProps) {
        super(scope, id, props);

        // Create an IAM User for Fly.io to access AWS resources
        const flyioUser = new iam.User(this, 'FlyioServiceUser', {
            userName: `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-flyio-user`,
        });

        // Separate IAM user for the retrieval server's Fly app, so its
        // credentials are scoped to what it actually touches (DynamoDB, KMS,
        // attachments bucket) instead of sharing the proxy's user. Codifies
        // infrastructure already live in AWS — see the PurgeJobs note in
        // dynamodb-stack.ts.
        const retrievalServerUser = new iam.User(this, 'RetrievalServerUser', {
            userName: `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-retrieval-flyio-user`,
        });

        // Grant DynamoDB read/write via a customer-managed policy attached to the user.
        // We used to call table.grantReadWriteData(flyioUser) per table, which appended
        // statements to the user's inline default policy. Inline user policies cap at
        // 2048 chars and we hit that ceiling as we added tables. Managed policies cap
        // at 6144 chars, so we consolidate every table + its indexes into one statement
        // per policy. 40 tables come to about 5,900 chars, so each policy holds at most
        // DYNAMODB_TABLES_PER_POLICY tables, in list order: appending a table to the list
        // never moves another table between policies.
        for (let start = 0; start < props.dynamoDbTableList.length; start += DYNAMODB_TABLES_PER_POLICY) {
            const group = props.dynamoDbTableList.slice(start, start + DYNAMODB_TABLES_PER_POLICY);
            const index = start / DYNAMODB_TABLES_PER_POLICY;
            new iam.ManagedPolicy(this, index === 0 ? 'FlyioDynamoDbAccess' : `FlyioDynamoDbAccess${index + 1}`, {
                users: [flyioUser, retrievalServerUser],
                statements: [
                    new iam.PolicyStatement({
                        actions: [
                            'dynamodb:BatchGetItem',
                            'dynamodb:GetRecords',
                            'dynamodb:GetShardIterator',
                            'dynamodb:Query',
                            'dynamodb:GetItem',
                            'dynamodb:Scan',
                            'dynamodb:ConditionCheckItem',
                            'dynamodb:BatchWriteItem',
                            'dynamodb:PutItem',
                            'dynamodb:UpdateItem',
                            'dynamodb:DeleteItem',
                            'dynamodb:DescribeTable',
                        ],
                        resources: group
                            .filter((table) => !DELETED_TABLES.has(table.tableName))
                            .flatMap((table) => [
                                table.tableArn,
                                `${table.tableArn}/index/*`,
                            ]),
                    }),
                ],
            });
        }

        // The retrieval server and the proxy read EmbeddingModelRegistry, a table
        // no stack here owns, so it is referenced by name.
        new iam.ManagedPolicy(this, 'FlyioEmbeddingModelRegistryRead', {
            users: [flyioUser, retrievalServerUser],
            statements: [
                new iam.PolicyStatement({
                    actions: ['dynamodb:GetItem'],
                    resources: [
                        `arn:${cdk.Aws.PARTITION}:dynamodb:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:table/EmbeddingModelRegistry`,
                    ],
                }),
            ],
        });

        // Attachments bucket access for the proxy server (presigns PUT/GET for
        // browser uploads; the retrieval server has its own grant below).
        // ListBucket lets HeadObject distinguish 404 from 403.
        // Managed policy for the same inline-policy-size reason as DynamoDB above.
        new iam.ManagedPolicy(this, 'FlyioAttachmentsBucketAccess', {
            users: [flyioUser],
            statements: [
                new iam.PolicyStatement({
                    actions: ['s3:GetObject', 's3:PutObject'],
                    resources: [props.attachmentsBucket.arnForObjects('*')],
                }),
                new iam.PolicyStatement({
                    // Tag/delete is deliberately limited to customer-owned
                    // keys — the purge pipeline tags and removes customer
                    // attachments but never touches other prefixes. The bucket
                    // is versioned, so an erasure deletes the noncurrent versions
                    // of those keys too (UA-704).
                    actions: ['s3:DeleteObject', 's3:DeleteObjectVersion', 's3:GetObjectTagging', 's3:PutObjectTagging'],
                    resources: [props.attachmentsBucket.arnForObjects('customers/*')],
                }),
                new iam.PolicyStatement({
                    actions: ['s3:ListBucket', 's3:ListBucketVersions'],
                    resources: [props.attachmentsBucket.bucketArn],
                }),
            ],
        });

        // The proxy reads the Mac app's release manifest and presigns downloads of its
        // releases; it never writes there. ListBucket makes a missing manifest a 404, not a 403.
        new iam.ManagedPolicy(this, 'FlyioDesktopReleasesRead', {
            users: [flyioUser],
            statements: [
                new iam.PolicyStatement({
                    actions: ['s3:GetObject'],
                    resources: [props.desktopReleasesBucket.arnForObjects('*')],
                }),
                new iam.PolicyStatement({
                    actions: ['s3:ListBucket'],
                    resources: [props.desktopReleasesBucket.bucketArn],
                }),
            ],
        });

        // Attachments access for the retrieval server (generated artifacts +
        // reading image bytes for LLM calls), mirroring the proxy's policy
        // minus deletion.
        new iam.ManagedPolicy(this, 'RetrievalAttachmentsBucketAccess', {
            users: [retrievalServerUser],
            statements: [
                new iam.PolicyStatement({
                    actions: ['s3:GetObject', 's3:PutObject'],
                    resources: [props.attachmentsBucket.arnForObjects('*')],
                }),
                new iam.PolicyStatement({
                    actions: ['s3:PutObjectTagging'],
                    resources: [props.attachmentsBucket.arnForObjects('customers/*')],
                }),
                new iam.PolicyStatement({
                    actions: ['s3:ListBucket'],
                    resources: [props.attachmentsBucket.bucketArn],
                }),
            ],
        });

        // Content reports are emailed through the support topic, which belongs to
        // the separately deployed SupportStack, so it is referenced by name.
        new iam.ManagedPolicy(this, 'ProxySupportTopicPublish', {
            users: [flyioUser],
            statements: [
                new iam.PolicyStatement({
                    actions: ['sns:Publish'],
                    resources: [
                        `arn:${cdk.Aws.PARTITION}:sns:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-support-requests`,
                    ],
                }),
            ],
        });

        // The proxy tells the index what changed, and reads how far a customer's deletion is there.
        // The queue and the table are the encoding service's, so they are referenced by name; the
        // queue's own policy lets this user in by its name. The table also holds what waits to be
        // embedded, which the proxy may not read.
        const encodingService = `encoding-service-${props.stage}`;
        new iam.ManagedPolicy(this, 'ProxyIndexEvents', {
            users: [flyioUser],
            statements: [
                new iam.PolicyStatement({
                    actions: ['sqs:SendMessage'],
                    resources: [`arn:${cdk.Aws.PARTITION}:sqs:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:${encodingService}-index-events`],
                }),
                new iam.PolicyStatement({
                    actions: ['dynamodb:GetItem'],
                    resources: [`arn:${cdk.Aws.PARTITION}:dynamodb:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:table/${encodingService}-embedding-queue`],
                    conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['deletion#*'] } },
                }),
            ],
        });

        // The proxy's customer-documents purge worker lists and hard-deletes
        // object VERSIONS in the per-stage customer-documents bucket. That
        // bucket belongs to the encoding service's stacks, so it is referenced
        // by name rather than imported.
        const customerDocumentsBucketArn = `arn:${cdk.Aws.PARTITION}:s3:::genflowly-${props.stage}-customer-documents`;
        new iam.ManagedPolicy(this, 'ProxyCustomerDocumentsPurge', {
            users: [flyioUser],
            statements: [
                new iam.PolicyStatement({
                    actions: ['s3:ListBucketVersions'],
                    resources: [customerDocumentsBucketArn],
                }),
                new iam.PolicyStatement({
                    actions: ['s3:DeleteObjectVersion'],
                    resources: [`${customerDocumentsBucketArn}/*`],
                }),
            ],
        });

        // Stored vendor keys: the proxy only encrypts what a customer or admin
        // types and never decrypts one (UA-508); the retrieval server only reads
        // them (UA-510). Neither may re-encrypt or make data keys.
        props.kmsKey.grant(flyioUser, 'kms:Encrypt');
        props.kmsKey.grantDecrypt(retrievalServerUser);

        // Sealed connector keys: the proxy reads the public key, only the retrieval
        // server opens them (UA-580). The retrieval app deploys with its own user's keys.
        props.sealingKey.grant(flyioUser, 'kms:GetPublicKey');
        props.sealingKey.grant(retrievalServerUser, 'kms:Decrypt');

        // The admin audit log is append-only for both apps, whatever the table grants above say:
        // the proxy only puts and queries rows (AdminAuditLogRepository) and the engine never
        // touches the table. DynamoDB's TTL expires rows without either user's permissions.
        const adminAuditLogArn = `arn:${cdk.Aws.PARTITION}:dynamodb:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:table/${ADMIN_AUDIT_LOG_TABLE}`;
        const auditLogRewrites = [
            'dynamodb:UpdateItem',
            'dynamodb:DeleteItem',
            'dynamodb:BatchWriteItem',
            'dynamodb:PartiQLUpdate',
            'dynamodb:PartiQLDelete',
        ];
        flyioUser.addToPrincipalPolicy(new iam.PolicyStatement({
            effect: iam.Effect.DENY,
            actions: auditLogRewrites,
            resources: [adminAuditLogArn],
        }));
        retrievalServerUser.addToPrincipalPolicy(new iam.PolicyStatement({
            effect: iam.Effect.DENY,
            actions: [...auditLogRewrites, 'dynamodb:PutItem', 'dynamodb:PartiQLInsert'],
            resources: [adminAuditLogArn],
        }));

        const generations = [...new Set(props.accessKeyGenerations ?? FLY_ACCESS_KEY_GENERATIONS[props.stage])].sort((a, b) => a - b);
        if (generations.length < 1 || generations.length > 2 || generations.some((g) => !Number.isInteger(g) || g < 1)) {
            throw new Error('Each Fly user holds one or two access key generations, numbered from 1');
        }
        if (Math.max(...generations) <= LAST_CLOUDFORMATION_GENERATION) {
            throw new Error('The newest access key generation is one that lambda/fly_secrets makes');
        }
        const names = flySecretNames(props.stage);
        const flySecrets = new FlySecrets(this, 'FlySecrets', {
            stage: props.stage,
            kmsKey: props.kmsKey,
            users: [flyioUser, retrievalServerUser],
            deployRoleName: deployRoleName(props.stage),
        });
        const keysOf = (user: iam.User, id: string, parameterName: string) => {
            let previous: Construct | undefined;
            for (const generation of generations) {
                const key: Construct = generation <= LAST_CLOUDFORMATION_GENERATION
                    ? new iam.AccessKey(this, `${id}G${generation}`, { user })
                    : flySecrets.accessKey(`${id}G${generation}`, user, generation, parameterName);
                // The newest is stored last.
                if (previous) key.node.addDependency(previous);
                previous = key;
            }
        };
        keysOf(flyioUser, 'FlyioUserAccessKey', names.proxyAwsAccessKey);
        keysOf(retrievalServerUser, 'RetrievalServerAccessKey', names.retrievalAwsAccessKey);

        // The key the proxy signs its engine requests with and the engine verifies them by
        // (ENGINE_SERVICE_KEY on both Fly apps).
        flySecrets.sharedKey('EngineServiceKey', names.engineServiceKey);
    }
}
