import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import { STAGES } from '@genflowly/cdk-commons';
import { checkWithNagPacks } from '../lib/nag';
import { DEPLOYED_STAGES, synthesize } from './synth-app';

for (const stage of DEPLOYED_STAGES) {
  test(`${stage}: the AwsSolutions and HIPAA.Security packs find nothing unacknowledged (UA-731)`, () => {
    const app = synthesize(stage);
    assert.deepEqual(
      app.violations.map((v) => `${v.severity} ${v.rule} at ${v.path}`),
      []
    );
    assert.deepEqual(app.stacks.flatMap((s) => s.errors), []);
    assert.equal(app.status, 0);
  });
}

test('the packs fail the synth of a construct that breaks a rule', () => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'Plain');
  new s3.Bucket(stack, 'Unlogged');
  checkWithNagPacks(app, STAGES.PROD);
  assert.throws(() => app.synth(), /Validation failed/);
});

function synthFlyPolicy(resource: string) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'gen-ai-proxy-service-FlyioIamStack');
  new iam.ManagedPolicy(stack, 'FlyioDynamoDbAccess', {
    statements: [new iam.PolicyStatement({ actions: ['dynamodb:GetItem'], resources: [resource] })],
  });
  checkWithNagPacks(app, STAGES.PROD);
  return () => app.synth();
}

test('a Fly policy whose wildcard ends a path under one named bucket is acknowledged (UA-731)', () => {
  assert.doesNotThrow(synthFlyPolicy('arn:aws:s3:::some-bucket/customers/*'));
});

for (const resource of ['*', 'arn:aws:dynamodb:us-east-1:111111111111:table/*', 'arn:aws:s3:::*', 'arn:aws:s3:::some-bucket/*/private']) {
  test(`a Fly policy that grants ${resource} is not acknowledged, so the synth fails (UA-731)`, () => {
    assert.throws(synthFlyPolicy(resource), /Validation failed/);
  });
}
