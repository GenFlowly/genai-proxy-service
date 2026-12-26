import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { AUDITED_TABLES, AuditStack, GUARDDUTY_DETECTOR_CONTEXT_KEY } from '../lib/audit-stack';
import { DEPLOYED_STAGES, SynthesizedStack, synthApp } from './synth-app';

const AUDIT_STACK = 'gen-ai-proxy-service-AuditStack';
const STAGE_SETTINGS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'cdk.json'), 'utf8')).context[
  'genai-proxy-service:stages'
];

const stackOf = (stacks: SynthesizedStack[], id: string) => {
  const stack = stacks.find((s) => s.id === id);
  assert.ok(stack, `no stack ${id}`);
  return stack.template.Resources ?? {};
};
const one = (resources: Record<string, any>, type: string): [string, any] => {
  const found = Object.entries(resources).filter(([, r]) => r.Type === type);
  assert.equal(found.length, 1, `expected one ${type}`);
  return found[0];
};
const arnJoin = (service: string, resource: string) => ({
  'Fn::Join': [
    '',
    ['arn:', { Ref: 'AWS::Partition' }, `:${service}:`, { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, `:${resource}`],
  ],
});

for (const stage of DEPLOYED_STAGES) {
  const stacks = synthApp(stage);
  const audit = stackOf(stacks, AUDIT_STACK);
  const [keyId, key] = one(audit, 'AWS::KMS::Key');
  const [bucketId, bucket] = one(audit, 'AWS::S3::Bucket');
  const [, trail] = one(audit, 'AWS::CloudTrail::Trail');
  const trailArn = arnJoin('cloudtrail', `trail/gen-ai-proxy-service-${stage}-audit-trail`);

  test(`${stage}: one multi-region trail with log file validation, KMS-encrypted with the stack's key (UA-693)`, () => {
    assert.equal(trail.Properties.TrailName, `gen-ai-proxy-service-${stage}-audit-trail`);
    assert.equal(trail.Properties.IsLogging, true);
    assert.equal(trail.Properties.IsMultiRegionTrail, true);
    assert.equal(trail.Properties.IncludeGlobalServiceEvents, true);
    assert.equal(trail.Properties.EnableLogFileValidation, true);
    assert.deepEqual(trail.Properties.KMSKeyId, { 'Fn::GetAtt': [keyId, 'Arn'] });
    assert.deepEqual(trail.Properties.S3BucketName, { Ref: bucketId });
    assert.equal(trail.Properties.EventSelectors, undefined);
  });

  test(`${stage}: the trail records every management event (UA-693)`, () => {
    const selectors = trail.Properties.AdvancedEventSelectors;
    assert.ok(
      selectors.some(
        (s: any) => s.FieldSelectors.length === 1 && s.FieldSelectors[0].Field === 'eventCategory' && s.FieldSelectors[0].Equals[0] === 'Management'
      )
    );
  });

  test(`${stage}: the trail records item access on every PHI and key table, each a table of this app (UA-693)`, () => {
    const dynamo = trail.Properties.AdvancedEventSelectors.find((s: any) =>
      s.FieldSelectors.some((f: any) => f.Field === 'resources.type' && f.Equals.includes('AWS::DynamoDB::Table'))
    );
    assert.ok(dynamo, 'no DynamoDB data event selector');
    assert.deepEqual(dynamo.FieldSelectors.find((f: any) => f.Field === 'eventCategory').Equals, ['Data']);
    const arns = dynamo.FieldSelectors.find((f: any) => f.Field === 'resources.ARN').Equals;
    assert.deepEqual(arns, AUDITED_TABLES.map((name) => arnJoin('dynamodb', `table/${name}`)));
    const defined = new Set(
      Object.values<any>(stackOf(stacks, 'gen-ai-proxy-service-DynamoDBStack'))
        .filter((r) => r.Type === 'AWS::DynamoDB::Table')
        .map((r) => r.Properties.TableName)
    );
    assert.deepEqual(AUDITED_TABLES.filter((name) => !defined.has(name)), []);
    for (const name of ['Message', 'Conversation', 'CustomerVendorApiKeys', 'AdminAuditLog', 'CustomerGraphs', 'CustomerGraphNodes', 'CustomerPreferences', 'CustomerLocalMcpServers', 'CodingJobs', 'AgentTestRuns']) {
      assert.ok(AUDITED_TABLES.includes(name), name);
    }
  });

  test(`${stage}: the trail records object access in the attachments and customer-documents buckets (UA-693)`, () => {
    const objects = trail.Properties.AdvancedEventSelectors.find((s: any) =>
      s.FieldSelectors.some((f: any) => f.Field === 'resources.type' && f.Equals.includes('AWS::S3::Object'))
    );
    assert.ok(objects, 'no S3 data event selector');
    assert.deepEqual(objects.FieldSelectors.find((f: any) => f.Field === 'eventCategory').Equals, ['Data']);
    const prefixes = objects.FieldSelectors.find((f: any) => f.Field === 'resources.ARN').StartsWith;
    const buckets = [`gen-ai-proxy-service-${stage}-attachments`, ...STAGE_SETTINGS[stage].auditedExternalBuckets];
    assert.ok(buckets.includes(`genflowly-${stage}-customer-documents`));
    assert.deepEqual(
      prefixes,
      buckets.map((name) => ({ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:s3:::${name}/`]] }))
    );
  });

  test(`${stage}: the trail bucket is private, TLS-only, versioned, KMS-encrypted, archived at 90 days, kept 6 years and retained (UA-693)`, () => {
    const p = bucket.Properties;
    assert.equal(p.BucketName, `gen-ai-proxy-service-${stage}-audit-trail`);
    assert.deepEqual(p.PublicAccessBlockConfiguration, {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    assert.deepEqual(p.OwnershipControls, { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] });
    assert.equal(p.VersioningConfiguration.Status, 'Enabled');
    const sse = p.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault;
    assert.equal(sse.SSEAlgorithm, 'aws:kms');
    assert.deepEqual(sse.KMSMasterKeyID, { 'Fn::GetAtt': [keyId, 'Arn'] });
    const [rule] = p.LifecycleConfiguration.Rules;
    assert.deepEqual(rule.Transitions, [{ StorageClass: 'GLACIER', TransitionInDays: 90 }]);
    assert.equal(rule.ExpirationInDays, 2190);
    assert.deepEqual(rule.NoncurrentVersionTransitions, [{ StorageClass: 'GLACIER', TransitionInDays: 90 }]);
    assert.equal(rule.NoncurrentVersionExpiration.NoncurrentDays, 2190);
    assert.deepEqual(p.LoggingConfiguration, {
      DestinationBucketName: `gen-ai-proxy-service-${stage}-access-logs`,
      LogFilePrefix: 'audit-trail/',
    });
    assert.equal(bucket.DeletionPolicy, 'Retain');
    assert.deepEqual(p.ObjectLockConfiguration, {
      ObjectLockEnabled: 'Enabled',
      Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 2190 } },
    });
    assert.equal(p.ObjectLockEnabled, true);
  });

  test(`${stage}: only this trail may write to the trail bucket, over TLS (UA-693)`, () => {
    const [, policy] = one(audit, 'AWS::S3::BucketPolicy');
    const statements = policy.Properties.PolicyDocument.Statement;
    assert.ok(statements.some((s: any) => s.Effect === 'Deny' && s.Condition?.Bool?.['aws:SecureTransport'] === 'false'));
    const allows = statements.filter((s: any) => s.Effect === 'Allow');
    assert.deepEqual(allows.map((s: any) => s.Action).sort(), ['s3:GetBucketAcl', 's3:PutObject']);
    for (const s of allows) {
      assert.deepEqual(s.Principal, { Service: 'cloudtrail.amazonaws.com' });
      assert.deepEqual(s.Condition.StringEquals['aws:SourceArn'], trailArn);
    }
  });

  test(`${stage}: the trail key rotates, is retained, and lets only this trail encrypt (UA-693)`, () => {
    assert.equal(key.Properties.EnableKeyRotation, true);
    assert.equal(key.DeletionPolicy, 'Retain');
    const serviceStatements = key.Properties.KeyPolicy.Statement.filter((s: any) => s.Principal?.Service);
    assert.ok(serviceStatements.length > 0);
    for (const s of serviceStatements) {
      assert.deepEqual(s.Principal, { Service: 'cloudtrail.amazonaws.com' });
      assert.deepEqual(s.Condition.StringEquals['aws:SourceArn'], trailArn);
    }
    const encrypt = serviceStatements.find((s: any) => s.Action === 'kms:GenerateDataKey*');
    assert.ok(encrypt, 'CloudTrail cannot encrypt');
    assert.ok(encrypt.Condition.StringLike['kms:EncryptionContext:aws:cloudtrail:arn']);
  });

  test(`${stage}: no GuardDuty detector unless the context flag asks for one`, () => {
    assert.equal(Object.values<any>(audit).filter((r) => r.Type === 'AWS::GuardDuty::Detector').length, 0);
  });
}

test('the GuardDuty flag creates one detector that also watches S3 data events', () => {
  const app = new cdk.App({ context: { [GUARDDUTY_DETECTOR_CONTEXT_KEY]: 'true' } });
  const stack = new AuditStack(app, 'Audit', { stage: STAGES.PROD });
  const detectors = Object.values<any>(Template.fromStack(stack).findResources('AWS::GuardDuty::Detector'));
  assert.equal(detectors.length, 1);
  assert.equal(detectors[0].Properties.Enable, true);
  assert.deepEqual(detectors[0].Properties.Features, [{ Name: 'S3_DATA_EVENTS', Status: 'ENABLED' }]);
});

test('no workflow deploys the audit stack: the owner deploys it by hand, once per account', () => {
  const workflows = path.join(__dirname, '..', '..', '.github', 'workflows');
  for (const file of fs.readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f))) {
    const text = fs.readFileSync(path.join(workflows, file), 'utf8');
    assert.ok(!text.includes('AuditStack'), `${file} names the audit stack`);
    for (const line of text.split('\n').filter((l) => /\bcdk deploy\b/.test(l) && !l.trim().startsWith('#'))) {
      assert.ok(!/--all\b|cdk deploy\s*(--|$)/.test(line.trim()), `${file} deploys every stack: ${line.trim()}`);
    }
  }
});
