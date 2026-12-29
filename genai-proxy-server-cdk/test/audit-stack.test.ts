import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AUDITED_TABLES } from '../lib/audit-stack';
import { SynthesizedStack, synthApp } from './synth-app';

const AUDIT_STACK = 'gen-ai-proxy-service-AuditStack';
const TRAIL = 'gen-ai-proxy-service-production-audit-trail';
const DEPLOY_WORKFLOW = 'prod-proxy-server.yml';
const WORKFLOWS = path.join(__dirname, '..', '..', '.github', 'workflows');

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

const stacks = synthApp('production');
const audit = stackOf(stacks, AUDIT_STACK);
const [bucketId, bucket] = one(audit, 'AWS::S3::Bucket');
const [policyId, policy] = one(audit, 'AWS::S3::BucketPolicy');
const [, trail] = one(audit, 'AWS::CloudTrail::Trail');
const trailArn = arnJoin('cloudtrail', `trail/${TRAIL}`);

test('only production has the audit trail (UA-693)', () => {
  assert.ok(!synthApp('development').some((s) => s.id === AUDIT_STACK));
});

test('the audit stack is a trail, its bucket and the bucket policy: no key, no GuardDuty detector (UA-693)', () => {
  assert.deepEqual(
    Object.values<any>(audit)
      .map((r) => r.Type)
      .filter((type) => type !== 'AWS::CDK::Metadata')
      .sort(),
    ['AWS::CloudTrail::Trail', 'AWS::S3::Bucket', 'AWS::S3::BucketPolicy']
  );
});

test('one multi-region trail with log file validation, created after the bucket policy it needs (UA-693)', () => {
  assert.equal(trail.Properties.TrailName, TRAIL);
  assert.equal(trail.Properties.IsLogging, true);
  assert.equal(trail.Properties.IsMultiRegionTrail, true);
  assert.equal(trail.Properties.IncludeGlobalServiceEvents, true);
  assert.equal(trail.Properties.EnableLogFileValidation, true);
  assert.equal(trail.Properties.KMSKeyId, undefined);
  assert.deepEqual(trail.Properties.S3BucketName, { Ref: bucketId });
  assert.equal(trail.Properties.EventSelectors, undefined);
  assert.ok([trail.DependsOn].flat().includes(policyId));
});

test('the trail records every management event (UA-693)', () => {
  const selectors = trail.Properties.AdvancedEventSelectors;
  assert.ok(
    selectors.some(
      (s: any) => s.FieldSelectors.length === 1 && s.FieldSelectors[0].Field === 'eventCategory' && s.FieldSelectors[0].Equals[0] === 'Management'
    )
  );
});

test('the trail records item access on every audited table, each a table of this app (UA-693)', () => {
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

test('the trail records object access in the attachments and customer-documents buckets (UA-693)', () => {
  const objects = trail.Properties.AdvancedEventSelectors.find((s: any) =>
    s.FieldSelectors.some((f: any) => f.Field === 'resources.type' && f.Equals.includes('AWS::S3::Object'))
  );
  assert.ok(objects, 'no S3 data event selector');
  assert.deepEqual(objects.FieldSelectors.find((f: any) => f.Field === 'eventCategory').Equals, ['Data']);
  const prefixes = objects.FieldSelectors.find((f: any) => f.Field === 'resources.ARN').StartsWith;
  assert.deepEqual(
    prefixes,
    ['gen-ai-proxy-service-production-attachments', 'genflowly-production-customer-documents'].map((name) => ({
      'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:s3:::${name}/`]],
    }))
  );
});

test('the trail bucket is private, versioned, encrypted by S3 and logs its own access (UA-693)', () => {
  const p = bucket.Properties;
  assert.equal(p.BucketName, TRAIL);
  assert.deepEqual(p.PublicAccessBlockConfiguration, {
    BlockPublicAcls: true,
    BlockPublicPolicy: true,
    IgnorePublicAcls: true,
    RestrictPublicBuckets: true,
  });
  assert.deepEqual(p.OwnershipControls, { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] });
  assert.equal(p.VersioningConfiguration.Status, 'Enabled');
  assert.deepEqual(p.BucketEncryption.ServerSideEncryptionConfiguration, [
    { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
  ]);
  assert.deepEqual(p.LoggingConfiguration, {
    DestinationBucketName: 'gen-ai-proxy-service-production-access-logs',
    LogFilePrefix: 'audit-trail/',
  });
});

test('a log file is locked for a year, then deleted for good (UA-693)', () => {
  const p = bucket.Properties;
  assert.equal(p.ObjectLockEnabled, true);
  assert.deepEqual(p.ObjectLockConfiguration, {
    ObjectLockEnabled: 'Enabled',
    Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 365 } },
  });
  assert.deepEqual(p.LifecycleConfiguration.Rules, [
    { Id: 'expire-logs', Status: 'Enabled', ExpirationInDays: 365 },
    {
      Id: 'delete-expired-logs',
      Status: 'Enabled',
      ExpiredObjectDeleteMarker: true,
      NoncurrentVersionExpiration: { NoncurrentDays: 1 },
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
    },
  ]);
});

test('the bucket outlives its stack, but not a first deploy that fails, so the next deploy can retry (UA-693)', () => {
  assert.equal(bucket.DeletionPolicy, 'RetainExceptOnCreate');
  assert.equal(bucket.UpdateReplacePolicy, 'Retain');
});

test('only this trail may write to the trail bucket, over TLS (UA-693)', () => {
  const statements = policy.Properties.PolicyDocument.Statement;
  assert.ok(statements.some((s: any) => s.Effect === 'Deny' && s.Condition?.Bool?.['aws:SecureTransport'] === 'false'));
  const allows = statements.filter((s: any) => s.Effect === 'Allow');
  assert.deepEqual(allows.map((s: any) => s.Action).sort(), ['s3:GetBucketAcl', 's3:PutObject']);
  for (const s of allows) {
    assert.deepEqual(s.Principal, { Service: 'cloudtrail.amazonaws.com' });
    assert.deepEqual(s.Condition.StringEquals['aws:SourceArn'], trailArn);
  }
});

/** A workflow without its comment lines. */
const workflow = (file: string): string =>
  fs
    .readFileSync(path.join(WORKFLOWS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

test('the production deploy creates the audit trail as its last step, once the release is live (UA-693)', () => {
  const steps = workflow(DEPLOY_WORKFLOW).split(/^ {6}- /m).slice(1);
  const audits = steps.filter((step) => step.includes('AuditStack'));
  assert.equal(audits.length, 1);
  assert.equal(steps.at(-1), audits[0]);
  assert.match(audits[0], /run: node_modules\/\.bin\/cdk deploy gen-ai-proxy-service-AuditStack --require-approval never\s*$/);
  assert.ok(steps.some((step) => step.includes('cdk deploy gen-ai-proxy-service-S3Stack')));
});

test('no other workflow deploys the audit stack, and none deploys every stack (UA-693)', () => {
  for (const file of fs.readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))) {
    const text = workflow(file);
    if (file !== DEPLOY_WORKFLOW) assert.ok(!text.includes('AuditStack'), `${file} names the audit stack`);
    for (const line of text.split('\n').filter((l) => /\bcdk deploy\b/.test(l))) {
      assert.ok(!/--all\b|cdk deploy\s*(--|$)/.test(line.trim()), `${file} deploys every stack: ${line.trim()}`);
    }
  }
});
