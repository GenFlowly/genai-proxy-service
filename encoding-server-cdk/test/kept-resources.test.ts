// The buckets hold customers' files: neither goes from its stack.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { S3Stack } from '../lib/s3-stack';

for (const stage of [STAGES.BETA, STAGES.PROD]) {
  test(`${stage}: both buckets are there`, () => {
    const { Resources } = Template.fromStack(new S3Stack(new cdk.App(), 'encoding-service-S3Stack', { stage })).toJSON();
    assert.deepEqual(Object.values<any>(Resources).filter((r) => r.Type === 'AWS::S3::Bucket').map((r) => r.Properties.BucketName).sort(),
      [`encoding-service-${stage}-bucket`, `genflowly-${stage}-customer-documents`]);
  });
}
