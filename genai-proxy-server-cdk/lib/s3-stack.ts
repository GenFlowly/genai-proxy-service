import { Stack, CfnOutput, RemovalPolicy } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cdk from 'aws-cdk-lib';
import { GITHUB_ACTIONS_IAM_USER, STAGES } from '@genflowly/cdk-commons';
import { RESOURCE_NAMES } from './constants';
import { stageSettings } from './stage-settings';
import { acknowledgeNag } from './nag';

/** The bucket that receives the S3 server access logs of every bucket of the stage's app. */
export const accessLogsBucketName = (stage: STAGES) => `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${stage}-access-logs`;
/** Customer attachments: uploads, generated files and agent scratch files. */
export const attachmentsBucketName = (stage: STAGES) => `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${stage}-attachments`;

/** Sends a bucket's server access logs to the access-logs bucket under `prefix`, once its policy lets S3 deliver them. */
function logAccessTo(bucket: s3.Bucket, accessLogs: s3.Bucket, prefix: string) {
    (bucket.node.defaultChild as s3.CfnBucket).loggingConfiguration = {
        destinationBucketName: accessLogs.bucketName,
        logFilePrefix: prefix,
    };
    if (accessLogs.policy) bucket.node.addDependency(accessLogs.policy);
}

export interface S3StackProps extends cdk.StackProps {
    stage: STAGES;
}

export class S3Stack extends Stack {
    public readonly attachmentsBucket: s3.Bucket;
    public readonly desktopReleasesBucket: s3.Bucket;
    public readonly accessLogsBucket: s3.Bucket;

    constructor(scope: Construct, id: string, props: S3StackProps) {
        super(scope, id, props);

        const corsOrigins = stageSettings(this, props.stage).attachmentsCorsOrigins ?? [];
        if (corsOrigins.some((origin) => origin.includes('*'))) {
            throw new Error(`attachmentsCorsOrigins for ${props.stage} must name origins, not patterns: ${corsOrigins}`);
        }

        // S3 delivers server access logs only to an SSE-S3 bucket. Log delivery is granted by
        // bucket policy (ACLs are disabled), to this account's buckets of this stage's app only.
        this.accessLogsBucket = new s3.Bucket(this, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-access-logs`, {
            bucketName: accessLogsBucketName(props.stage),
            encryption: s3.BucketEncryption.S3_MANAGED,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
            enforceSSL: true,
            versioned: true,
            removalPolicy: RemovalPolicy.RETAIN,
            lifecycleRules: [
                {
                    id: 'expire-access-logs',
                    expiration: cdk.Duration.days(400),
                    noncurrentVersionExpiration: cdk.Duration.days(30),
                    abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
                },
            ],
        });
        acknowledgeNag(this.accessLogsBucket, 'HIPAA.Security-S3DefaultEncryptionKMS', 'S3 delivers server access logs only to SSE-S3 buckets');
        acknowledgeNag(this.accessLogsBucket, 'HIPAA.Security-S3BucketReplicationEnabled',
            'A second copy of request logs; the audit trail\'s data events are the six-year record (UA-693)');
        this.accessLogsBucket.addToResourcePolicy(new iam.PolicyStatement({
            principals: [new iam.ServicePrincipal('logging.s3.amazonaws.com')],
            actions: ['s3:PutObject'],
            resources: [this.accessLogsBucket.arnForObjects('*')],
            conditions: {
                StringEquals: { 'aws:SourceAccount': cdk.Aws.ACCOUNT_ID },
                ArnLike: {
                    'aws:SourceArn': `arn:${cdk.Aws.PARTITION}:s3:::${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-*`,
                },
            },
        }));

        this.attachmentsBucket = new s3.Bucket(this, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-attachments`, {
            bucketName: attachmentsBucketName(props.stage),
            encryption: s3.BucketEncryption.S3_MANAGED,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            enforceSSL: true,
            // Customer images: never auto-delete, and keep the bucket if the stack is torn down
            removalPolicy: RemovalPolicy.RETAIN,
            // An overwritten or deleted attachment stays restorable for 30 days.
            versioned: true,
            lifecycleRules: [
                {
                    // Agent scratch files (genai-engine graph/fs_tools.py tags
                    // them) belong to one request, which no later request can
                    // address, and nothing records their conversation, so a
                    // conversation delete can't find them: they expire instead.
                    id: 'expire-agent-scratch',
                    tagFilters: { retention: 'scratch' },
                    expiration: cdk.Duration.days(1),
                    noncurrentVersionExpiration: cdk.Duration.days(1),
                },
                {
                    id: 'expire-noncurrent-versions',
                    noncurrentVersionExpiration: cdk.Duration.days(30),
                    expiredObjectDeleteMarker: true,
                    abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
                },
            ],
            // Browser uploads/downloads go through presigned URLs, which carry their own
            // auth; CORS only lets the stage's own pages make the call. No origins, no rule.
            cors: corsOrigins.length === 0 ? undefined : [
                {
                    allowedMethods: [
                        s3.HttpMethods.PUT,
                        s3.HttpMethods.GET,
                        s3.HttpMethods.HEAD,
                    ],
                    allowedOrigins: corsOrigins,
                    allowedHeaders: ['*'],
                    maxAge: 3600,
                },
            ],
        });
        logAccessTo(this.attachmentsBucket, this.accessLogsBucket, 'attachments/');
        acknowledgeNag(this.attachmentsBucket, 'HIPAA.Security-S3DefaultEncryptionKMS',
            'Browsers PUT and GET through presigned URLs; SSE-KMS would need KMS grants on every presigning user. SSE-S3 is kept by decision (UA-713)');
        acknowledgeNag(this.attachmentsBucket, 'HIPAA.Security-S3BucketReplicationEnabled',
            'One region by decision; the off-bucket copy is the AWS Backup plan tracked in UA-692');

        new CfnOutput(this, 'AttachmentsBucketName', {
            value: this.attachmentsBucket.bucketName,
            description: 'Set this as ATTACHMENTS_BUCKET on the Fly.io apps',
        });

        new CfnOutput(this, 'AttachmentsBucketArn', {
            value: this.attachmentsBucket.bucketArn,
        });

        // The Mac app's releases and releases.json, the manifest that names the current one.
        // The release workflow writes them; the proxy hands out presigned links to them. Nothing
        // is public, and no CORS: the app and browsers follow the links, no page script fetches them.
        this.desktopReleasesBucket = new s3.Bucket(this, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-desktop-releases`, {
            bucketName: `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-desktop-releases`,
            encryption: s3.BucketEncryption.S3_MANAGED,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            enforceSSL: true,
            // Every published build stays downloadable, and an overwritten manifest can be restored.
            versioned: true,
            removalPolicy: RemovalPolicy.RETAIN,
        });
        logAccessTo(this.desktopReleasesBucket, this.accessLogsBucket, 'desktop-releases/');
        acknowledgeNag(this.desktopReleasesBucket, 'HIPAA.Security-S3DefaultEncryptionKMS',
            'App builds handed out by presigned URL, no customer data; SSE-S3 is enough');
        acknowledgeNag(this.desktopReleasesBucket, 'HIPAA.Security-S3BucketReplicationEnabled',
            'Versioned, and every build can be published again from the release workflows');

        // The Mac app's release workflows (mac-app-release.yml, mac-engine-publish.yml and
        // mac-model-publish.yml) run as the user the CDK deploys
        // use: it reads releases.json, uploads the release's files, then writes releases.json. It
        // never deletes. ListBucket makes a missing manifest a 404, not a 403.
        const releasesWrite = new iam.ManagedPolicy(this, 'GitHubActionsDesktopReleasesWrite', {
            users: [iam.User.fromUserName(this, 'GitHubActionsUser', GITHUB_ACTIONS_IAM_USER)],
            statements: [
                new iam.PolicyStatement({
                    actions: ['s3:GetObject', 's3:PutObject'],
                    resources: [this.desktopReleasesBucket.arnForObjects('*')],
                }),
                new iam.PolicyStatement({
                    actions: ['s3:ListBucket'],
                    resources: [this.desktopReleasesBucket.bucketArn],
                }),
            ],
        });

        acknowledgeNag(releasesWrite, 'HIPAA.Security-IAMUserNoPolicies',
            'GitHub Actions deploys as a static IAM user with access keys; an OIDC role replaces it (UA-694)');
        acknowledgeNag(releasesWrite, 'AwsSolutions-IAM5', 'The wildcard is the objects of the releases bucket; no action is a wildcard');

        new CfnOutput(this, 'DesktopReleasesBucketName', {
            value: this.desktopReleasesBucket.bucketName,
            description: 'Set this as RELEASES_BUCKET on the proxy server Fly.io app',
        });
    }
}
