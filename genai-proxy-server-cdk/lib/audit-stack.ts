import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { STAGES } from '@genflowly/cdk-commons';
import { RESOURCE_NAMES } from './constants';
import { accessLogsBucketName, attachmentsBucketName } from './s3-stack';
import { stageSettings } from './stage-settings';
import { acknowledgeNag } from './nag';

/** DynamoDB tables (DynamoDBStack) whose item reads and writes the trail records: people's content, keys, credentials, the admin audit log. */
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

/** How long a log file is kept, and how long it is locked against deletion. */
const RETENTION = cdk.Duration.days(365);

export interface AuditStackProps extends cdk.StackProps {
    stage: STAGES;
}

/**
 * The account's audit trail: every management event in every region, and item and object access on
 * the audited tables and buckets, in a locked bucket that keeps each log file for a year. Production
 * only (bin/cdk.ts); the production deploy creates it after the S3 stack, whose access-logs bucket
 * it names.
 */
export class AuditStack extends cdk.Stack {
    constructor(scope: Construct, id: string, props: AuditStackProps) {
        super(scope, id, props);

        const prefix = `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}`;
        const trailName = `${prefix}-audit-trail`;
        const trailArn = this.formatArn({ service: 'cloudtrail', resource: 'trail', resourceName: trailName });
        const cloudTrailService = new iam.ServicePrincipal('cloudtrail.amazonaws.com');

        const bucket = new s3.Bucket(this, 'AuditTrailBucket', {
            bucketName: trailName,
            encryption: s3.BucketEncryption.S3_MANAGED,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
            enforceSSL: true,
            versioned: true,
            // Until its retention ends, only a principal with s3:BypassGovernanceRetention can delete a
            // log file; COMPLIANCE would bind even the root user, irreversibly.
            objectLockEnabled: true,
            objectLockDefaultRetention: s3.ObjectLockRetention.governance(RETENTION),
            // Kept when the stack goes, but removed when the deploy that creates it fails: the bucket's
            // name is fixed, so a leftover one would fail every later try.
            removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
            lifecycleRules: [
                { id: 'expire-logs', expiration: RETENTION },
                {
                    // Expiry only hides a versioned object; this deletes it. Lifecycle skips a version
                    // that is still locked, so a hidden or overwritten log file lasts its full year.
                    id: 'delete-expired-logs',
                    noncurrentVersionExpiration: cdk.Duration.days(1),
                    expiredObjectDeleteMarker: true,
                    abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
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
            advancedEventSelectors: [
                {
                    name: 'Management events',
                    fieldSelectors: [{ field: 'eventCategory', equalTo: ['Management'] }],
                },
                {
                    name: 'Item access on the audited tables',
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
                    name: 'Object access in the audited buckets',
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
            'The bucket is the record; no alarm reads the events, by decision (UA-693)');
        acknowledgeNag(trail, 'HIPAA.Security-CloudTrailEncryptionEnabled',
            'SSE-S3 by decision: the log files name who accessed what, never the content, and no app identity can read the bucket (UA-693)');
        acknowledgeNag(bucket, 'HIPAA.Security-S3DefaultEncryptionKMS', 'SSE-S3 by decision, as for the trail (UA-693)');
        acknowledgeNag(bucket, 'HIPAA.Security-S3BucketReplicationEnabled',
            'Versioned and locked, with log file validation; one copy by decision (UA-693)');
    }
}
