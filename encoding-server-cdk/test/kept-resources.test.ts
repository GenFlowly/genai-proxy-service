// The stacks of the old pipeline are in the accounts until a person deletes them, and import these exports by name:
// a deploy that drops one fails. And no bucket or repository goes from a stack.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { EcrStack } from '../lib/ecr-stack';
import { S3Stack } from '../lib/s3-stack';

const REPOSITORIES = [
  ['IngestionLambdaRepo80F9CDDB', 'Arn141A54CB', 'A77E5B3B', 'ingestion'],
  ['ParseAndChunkLambdaRepoA2C2CE06', 'Arn319D1206', 'DC3E88CE', 'parse-and-chunk'],
  ['CreateAndStoreLambdaRepoB74B8BE3', 'Arn584F9107', '4D9EE868', 'create-and-store'],
  ['StoreEmbeddingsLambdaRepo755A5589', 'Arn64C90C7F', '6A4E503D', 'store-embeddings'],
  ['CreateCollectionsLambdaRepo8D3737C8', 'ArnBD411EE1', '6390206C', 'create-collections'],
];
const BUCKET: Record<string, string[]> = {
  development: ['ExportsOutputFnGetAttgenflowlydevelopmentcustomerdocuments4BC56332Arn45381DAD', 'ExportsOutputRefgenflowlydevelopmentcustomerdocuments4BC56332876774A9'],
  production: ['ExportsOutputFnGetAttgenflowlyproductioncustomerdocumentsE60F6B4FArn12FAA86A', 'ExportsOutputRefgenflowlyproductioncustomerdocumentsE60F6B4F089DDC7C'],
};

for (const stage of [STAGES.BETA, STAGES.PROD]) {
  const of = (stack: cdk.Stack) => {
    const { Outputs, Resources } = Template.fromStack(stack).toJSON();
    return { resources: Resources as Record<string, any>,
      exports: new Map(Object.values<any>(Outputs).filter((o) => o.Export).map((o) => [o.Export.Name, o.Value])) };
  };

  test(`${stage}: the repositories of the old images are there, under the exports the old stacks import`, () => {
    const { resources, exports } = of(new EcrStack(new cdk.App(), 'encoding-service-EcrStack', { stage }));
    for (const [id, arn, ref, name] of REPOSITORIES) {
      assert.equal(resources[id].Properties.RepositoryName, `encoding-service-${stage}-${name}-repo`);
      assert.deepEqual(exports.get(`encoding-service-EcrStack:ExportsOutputFnGetAtt${id}${arn}`), { 'Fn::GetAtt': [id, 'Arn'] });
      assert.deepEqual(exports.get(`encoding-service-EcrStack:ExportsOutputRef${id}${ref}`), { Ref: id });
    }
  });

  test(`${stage}: both buckets are there, and the export the old stack imports`, () => {
    const { resources, exports } = of(new S3Stack(new cdk.App(), 'encoding-service-S3Stack', { stage }));
    assert.deepEqual(Object.values(resources).filter((r) => r.Type === 'AWS::S3::Bucket').map((r) => r.Properties.BucketName).sort(),
      [`encoding-service-${stage}-bucket`, `genflowly-${stage}-customer-documents`]);
    for (const name of BUCKET[stage]) assert.ok(exports.has(`encoding-service-S3Stack:${name}`), name);
  });
}
