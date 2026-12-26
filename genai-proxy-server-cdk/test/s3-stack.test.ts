import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { S3Stack } from '../lib/s3-stack';
import { DEPLOYED_STAGES, resourcesOfType, synthApp } from './synth-app';

const STAGE_SETTINGS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'cdk.json'), 'utf8')).context[
  'genai-proxy-service:stages'
];

const bucketNamed = (stage: string, suffix: string) => {
  const name = `gen-ai-proxy-service-${stage}-${suffix}`;
  const found = resourcesOfType(synthApp(stage), 'AWS::S3::Bucket').find(([, b]) => b.Properties?.BucketName === name);
  assert.ok(found, `no bucket ${name}`);
  return found[1];
};

const logicalIdOf = (stage: string, suffix: string) => {
  const name = `gen-ai-proxy-service-${stage}-${suffix}`;
  const found = resourcesOfType(synthApp(stage), 'AWS::S3::Bucket').find(([, b]) => b.Properties?.BucketName === name);
  return found?.[0].split('/')[1];
};

for (const stage of DEPLOYED_STAGES) {
  test(`${stage}: attachments keep overwritten and deleted objects 30 days, then drop them (UA-713)`, () => {
    const bucket = bucketNamed(stage, 'attachments');
    assert.equal(bucket.Properties.VersioningConfiguration?.Status, 'Enabled');
    const rules = bucket.Properties.LifecycleConfiguration.Rules;
    const general = rules.find((r: any) => !r.TagFilters && !r.Prefix);
    assert.ok(general, 'no lifecycle rule for every object');
    assert.equal(general.NoncurrentVersionExpiration?.NoncurrentDays, 30);
    assert.equal(general.AbortIncompleteMultipartUpload?.DaysAfterInitiation, 1);
    const scratch = rules.find((r: any) => r.Id === 'expire-agent-scratch');
    assert.equal(scratch.ExpirationInDays, 1);
    assert.equal(scratch.NoncurrentVersionExpiration?.NoncurrentDays, 1);
  });

  test(`${stage}: attachments CORS names the stage's browser origins, never any origin (UA-713)`, () => {
    const bucket = bucketNamed(stage, 'attachments');
    const origins = bucket.Properties.CorsConfiguration.CorsRules.flatMap((r: any) => r.AllowedOrigins);
    assert.ok(!origins.some((o: string) => o.includes('*')), `wildcard origin in ${origins}`);
    assert.deepEqual(origins, STAGE_SETTINGS[stage].attachmentsCorsOrigins);
  });

  test(`${stage}: the attachments and desktop-releases buckets log every request to the access-logs bucket (UA-693)`, () => {
    const logsId = logicalIdOf(stage, 'access-logs');
    for (const [suffix, prefix] of [['attachments', 'attachments/'], ['desktop-releases', 'desktop-releases/']]) {
      const logging = bucketNamed(stage, suffix).Properties.LoggingConfiguration;
      assert.deepEqual(logging, { DestinationBucketName: { Ref: logsId }, LogFilePrefix: prefix }, suffix);
    }
  });

  test(`${stage}: the access-logs bucket is private, owner-enforced, SSE-S3, versioned, kept 400 days and retained (UA-693)`, () => {
    const logs = bucketNamed(stage, 'access-logs');
    assert.deepEqual(logs.Properties.PublicAccessBlockConfiguration, {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    assert.deepEqual(logs.Properties.OwnershipControls, { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] });
    assert.equal(
      logs.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm,
      'AES256'
    );
    assert.equal(logs.Properties.VersioningConfiguration?.Status, 'Enabled');
    const rule = logs.Properties.LifecycleConfiguration.Rules[0];
    assert.equal(rule.ExpirationInDays, 400);
    assert.equal(logs.DeletionPolicy, 'Retain');
    assert.equal(logs.Properties.AccessControl, undefined);
  });

  test(`${stage}: only S3 log delivery for this app's buckets in this account may write to the access-logs bucket (UA-693)`, () => {
    const logsId = logicalIdOf(stage, 'access-logs');
    const policy = resourcesOfType(synthApp(stage), 'AWS::S3::BucketPolicy').find(
      ([, p]) => p.Properties.Bucket?.Ref === logsId
    );
    assert.ok(policy, 'no access-logs bucket policy');
    const allows = policy[1].Properties.PolicyDocument.Statement.filter((s: any) => s.Effect === 'Allow');
    assert.equal(allows.length, 1);
    assert.deepEqual(allows[0].Principal, { Service: 'logging.s3.amazonaws.com' });
    assert.equal(allows[0].Action, 's3:PutObject');
    assert.deepEqual(allows[0].Condition.StringEquals, { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } });
    assert.deepEqual(allows[0].Condition.ArnLike, {
      'aws:SourceArn': { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:s3:::gen-ai-proxy-service-${stage}-*`]] },
    });
    const denies = policy[1].Properties.PolicyDocument.Statement.filter((s: any) => s.Effect === 'Deny');
    assert.ok(denies.some((s: any) => s.Condition?.Bool?.['aws:SecureTransport'] === 'false'), 'no TLS-only statement');
  });
}

test('without stage settings the attachments bucket allows no cross-origin browser call', () => {
  const stack = new S3Stack(new cdk.App(), 'S3', { stage: STAGES.PROD });
  const buckets = Template.fromStack(stack).findResources('AWS::S3::Bucket', {
    Properties: { BucketName: 'gen-ai-proxy-service-production-attachments' },
  });
  const [attachments] = Object.values<any>(buckets);
  assert.equal(attachments.Properties.CorsConfiguration, undefined);
});

test('a wildcard origin in the stage settings fails the synth', () => {
  const app = new cdk.App({
    context: { 'genai-proxy-service:stages': { production: { attachmentsCorsOrigins: ['https://*.example.com'] } } },
  });
  assert.throws(() => new S3Stack(app, 'S3', { stage: STAGES.PROD }), /attachmentsCorsOrigins/);
});
