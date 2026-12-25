import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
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
