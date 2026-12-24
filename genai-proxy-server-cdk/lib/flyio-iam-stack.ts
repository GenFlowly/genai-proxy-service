import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { ITable } from 'aws-cdk-lib/aws-dynamodb';
import { IKey } from 'aws-cdk-lib/aws-kms';
import { IBucket } from 'aws-cdk-lib/aws-s3';
import { RESOURCE_NAMES } from './constants';
import { STAGES } from '@genflowly/cdk-commons';

// IAM caps a managed policy at 6,144 characters; see FlyioDynamoDbAccess below.
const DYNAMODB_TABLES_PER_POLICY = 40;

export interface FlyioIamStackProps extends cdk.StackProps {
    stage: STAGES;
    dynamoDbTableList: ITable[];
    kmsKey: IKey;
    sealingKey: IKey;
    attachmentsBucket: IBucket;
    desktopReleasesBucket: IBucket;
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
                        resources: group.flatMap((table) => [
                            table.tableArn,
                            `${table.tableArn}/index/*`,
                        ]),
                    }),
                ],
            });
        }

        // The retrieval server re-embeds conversation exchanges itself and reads
        // per-model chunking from EmbeddingModelRegistry, a table the encoding
        // service's stacks own, so it is referenced by name. The proxy reads it too.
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
                    // attachments but never touches other prefixes.
                    actions: ['s3:DeleteObject', 's3:GetObjectTagging', 's3:PutObjectTagging'],
                    resources: [props.attachmentsBucket.arnForObjects('customers/*')],
                }),
                new iam.PolicyStatement({
                    actions: ['s3:ListBucket'],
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

        // Grant access to invoke Lambda functions
        flyioUser.addToPrincipalPolicy(new iam.PolicyStatement({
            actions: ['lambda:InvokeFunction'],
            resources: ['*'], // Can be scoped down to specific lambda ARNs if known
        }));

        // Create access keys for the users
        const accessKey = new iam.AccessKey(this, 'FlyioUserAccessKey', { user: flyioUser });
        const retrievalAccessKey = new iam.AccessKey(this, 'RetrievalServerAccessKey', { user: retrievalServerUser });

        // Output the credentials so they can be securely added to Fly.io.
        // The proxy deploy reads the FlyioAws* pair (the Proxy* pair is the
        // same key under its per-app name); the retrieval deploy reads the
        // Retrieval* pair.
        new cdk.CfnOutput(this, 'FlyioAwsAccessKeyId', {
            value: accessKey.accessKeyId,
            description: 'Set this as AWS_ACCESS_KEY_ID in Fly.io secrets',
        });

        new cdk.CfnOutput(this, 'FlyioAwsSecretAccessKey', {
            value: accessKey.secretAccessKey.unsafeUnwrap(), // Only outputs once at creation time
            description: 'Set this as AWS_SECRET_ACCESS_KEY in Fly.io secrets',
        });

        new cdk.CfnOutput(this, 'ProxyAwsAccessKeyId', {
            value: accessKey.accessKeyId,
            description: 'AWS_ACCESS_KEY_ID of the proxy server Fly.io app',
        });

        new cdk.CfnOutput(this, 'ProxyAwsSecretAccessKey', {
            value: accessKey.secretAccessKey.unsafeUnwrap(),
            description: 'AWS_SECRET_ACCESS_KEY of the proxy server Fly.io app',
        });

        new cdk.CfnOutput(this, 'RetrievalAwsAccessKeyId', {
            value: retrievalAccessKey.accessKeyId,
            description: 'AWS_ACCESS_KEY_ID of the retrieval server Fly.io app',
        });

        new cdk.CfnOutput(this, 'RetrievalAwsSecretAccessKey', {
            value: retrievalAccessKey.secretAccessKey.unsafeUnwrap(),
            description: 'AWS_SECRET_ACCESS_KEY of the retrieval server Fly.io app',
        });
    }
}
