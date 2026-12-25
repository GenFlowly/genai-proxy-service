import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import * as guardduty from 'aws-cdk-lib/aws-guardduty';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { STAGES } from '@genflowly/cdk-commons';
import { RESOURCE_NAMES } from './constants';
import { accessLogsBucketName, attachmentsBucketName } from './s3-stack';
import { stageSettings } from './stage-settings';
import { acknowledgeNag } from './nag';

/** DynamoDB tables (DynamoDBStack) whose item reads and writes the trail records: PHI, keys, credentials, the admin audit log. */
export const AUDITED_TABLES: readonly string[] = [
    'Message',
    'Conversation',
    'CustomerMemory',
    'CustomerNotes',
    'CustomerProfile',
    'CustomerVendorApiKeys',
    'CustomerToolCredentials',
    'CustomerVectorDBConfig',
    'CustomerSupabaseConfig',
    'CustomerDeveloperApiKeys',
    'SystemApiKeys',
    'ContextSnapshots',
    'CodingJobEvents',
    'Instructions',
    'Parts',
    'EntityVersions',
    'SharedConversations',
    'ContentReports',
    'AdminAuditLog',
    'CustomerGraphs',
    'CustomerGraphNodes',
    'CustomerPreferences',
    'CustomerLocalMcpServers',
    'CodingJobs',
    'AgentTestRuns',
];

/** Context flag (`-c genai-proxy-service:guardDutyDetector=true`) that creates the region's GuardDuty detector. */
export const GUARDDUTY_DETECTOR_CONTEXT_KEY = 'genai-proxy-service:guardDutyDetector';

/** HIPAA keeps audit records six years (§164.316(b)(2)(i)). */
const RETENTION = cdk.Duration.days(6 * 365);
const ARCHIVE_AFTER = cdk.Duration.days(90);

export interface AuditStackProps extends cdk.StackProps {
    stage: STAGES;
}

/**
 * The account's audit trail: every management event in every region, and item and object access on
 * the PHI tables and buckets, in a KMS-encrypted bucket kept six years. Not deployed by the CI
 * workflows: the owner deploys it once per account, after the S3 stack (its access-logs bucket).
 */
export class AuditStack extends cdk.Stack {
    constructor(scope: Construct, id: string, props: AuditStackProps) {
        super(scope, id, props);

        const prefix = `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}`;
        const trailName = `${prefix}-audit-trail`;
        const trailArn = this.formatArn({ service: 'cloudtrail', resource: 'trail', resourceName: trailName });
        const cloudTrailService = new iam.ServicePrincipal('cloudtrail.amazonaws.com');

        const key = new kms.Key(this, 'AuditTrailKey', {
            alias: `${prefix}-audit-trail-key`,
            description: 'Encrypts the audit trail log files',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.RETAIN,
        });
        key.addToResourcePolicy(new iam.PolicyStatement({
            sid: 'AuditTrailEncryptsLogFiles',
            principals: [cloudTrailService],
            actions: ['kms:GenerateDataKey*'],
            resources: ['*'],
            conditions: {
                StringEquals: { 'aws:SourceArn': trailArn },
                StringLike: { 'kms:EncryptionContext:aws:cloudtrail:arn': `arn:${this.partition}:cloudtrail:*:${this.account}:trail/*` },
            },
        }));
        key.addToResourcePolicy(new iam.PolicyStatement({
            sid: 'AuditTrailDescribesKey',
            principals: [cloudTrailService],
            actions: ['kms:DescribeKey'],
            resources: ['*'],
            conditions: { StringEquals: { 'aws:SourceArn': trailArn } },
        }));

        const bucket = new s3.Bucket(this, 'AuditTrailBucket', {
            bucketName: trailName,
            encryption: s3.BucketEncryption.KMS,
            encryptionKey: key,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
            enforceSSL: true,
            versioned: true,
            // Each log file stays undeletable for the retention period by anyone without
            // s3:BypassGovernanceRetention; COMPLIANCE would bind even the root user, irreversibly.
            objectLockEnabled: true,
            objectLockDefaultRetention: s3.ObjectLockRetention.governance(RETENTION),
            removalPolicy: cdk.RemovalPolicy.RETAIN,
            lifecycleRules: [
                {
                    id: 'archive-then-expire',
                    transitions: [{ storageClass: s3.StorageClass.GLACIER, transitionAfter: ARCHIVE_AFTER }],
                    expiration: RETENTION,
                    noncurrentVersionTransitions: [{ storageClass: s3.StorageClass.GLACIER, transitionAfter: ARCHIVE_AFTER }],
                    noncurrentVersionExpiration: RETENTION,
                },
            ],
        });
        (bucket.node.defaultChild as s3.CfnBucket).loggingConfiguration = {
            destinationBucketName: accessLogsBucketName(props.stage),
            logFilePrefix: 'audit-trail/',
        };
        bucket.addToResourcePolicy(new iam.PolicyStatement({
            sid: 'AuditTrailChecksBucketAcl',
            principals: [cloudTrailService],
            actions: ['s3:GetBucketAcl'],
            resources: [bucket.bucketArn],
            conditions: { StringEquals: { 'aws:SourceArn': trailArn } },
        }));
        bucket.addToResourcePolicy(new iam.PolicyStatement({
            sid: 'AuditTrailWritesLogFiles',
            principals: [cloudTrailService],
            actions: ['s3:PutObject'],
            resources: [bucket.arnForObjects(`AWSLogs/${this.account}/*`)],
            conditions: {
                StringEquals: { 's3:x-amz-acl': 'bucket-owner-full-control', 'aws:SourceArn': trailArn },
            },
        }));

        const auditedBuckets = [attachmentsBucketName(props.stage), ...(stageSettings(this, props.stage).auditedExternalBuckets ?? [])];
        const trail = new cloudtrail.CfnTrail(this, 'AuditTrail', {
            trailName,
            isLogging: true,
            isMultiRegionTrail: true,
            includeGlobalServiceEvents: true,
            enableLogFileValidation: true,
            s3BucketName: bucket.bucketName,
            kmsKeyId: key.keyArn,
            advancedEventSelectors: [
                {
                    name: 'Management events',
                    fieldSelectors: [{ field: 'eventCategory', equalTo: ['Management'] }],
                },
                {
                    name: 'Item access on PHI and key tables',
                    fieldSelectors: [
                        { field: 'eventCategory', equalTo: ['Data'] },
                        { field: 'resources.type', equalTo: ['AWS::DynamoDB::Table'] },
                        {
                            field: 'resources.ARN',
                            equalTo: AUDITED_TABLES.map((name) =>
                                this.formatArn({ service: 'dynamodb', resource: 'table', resourceName: name })),
                        },
                    ],
                },
                {
                    name: 'Object access in PHI buckets',
                    fieldSelectors: [
                        { field: 'eventCategory', equalTo: ['Data'] },
                        { field: 'resources.type', equalTo: ['AWS::S3::Object'] },
                        { field: 'resources.ARN', startsWith: auditedBuckets.map((name) => `arn:${this.partition}:s3:::${name}/`) },
                    ],
                },
            ],
        });
        // CloudTrail checks the bucket policy when the trail is created.
        trail.node.addDependency(bucket.policy!);
        acknowledgeNag(trail, 'HIPAA.Security-CloudTrailCloudWatchLogsEnabled',
            'The KMS-encrypted bucket is the six-year record; CloudWatch Logs delivery with alarms is a UA-693 follow-up');
        acknowledgeNag(bucket, 'HIPAA.Security-S3BucketReplicationEnabled',
            'Versioned, with log file validation; a cross-account log archive is a UA-693 follow-up');

        // An account has one detector per region: creating a second one fails the deploy.
        const detectorFlag = this.node.tryGetContext(GUARDDUTY_DETECTOR_CONTEXT_KEY);
        if (detectorFlag === true || detectorFlag === 'true') {
            new guardduty.CfnDetector(this, 'GuardDutyDetector', {
                enable: true,
                findingPublishingFrequency: 'FIFTEEN_MINUTES',
                features: [{ name: 'S3_DATA_EVENTS', status: 'ENABLED' }],
            });
        }
    }
}
