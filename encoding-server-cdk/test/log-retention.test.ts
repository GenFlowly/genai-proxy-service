// UA-710: every log group the app writes expires. A Lambda's own group
// (/aws/lambda/<name>) already exists in the accounts, so its retention is
// set through Custom::LogRetention rather than a new LogGroup resource.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { STAGES } from '@genflowly/cdk-commons';
import { EcrStack } from '../lib/ecr-stack';
import { S3Stack } from '../lib/s3-stack';
import { SqsStack } from '../lib/sqs-stack';
import { LambdaStack } from '../lib/lambda-stack';
import { StepFunctionsV2Stack } from '../lib/stepfunctions-v2-stack';

const app = new cdk.App();
const stage = STAGES.PROD;
const ecr = new EcrStack(app, 'Ecr', { stage });
const s3 = new S3Stack(app, 'S3', { stage });
const sqs = new SqsStack(app, 'Sqs', { stage });
const lambdaStack = new LambdaStack(app, 'Lambda', {
  stage,
  ingestionQueue: sqs.ingestionQueue,
  rawEmailBucket: s3.rawEmailBucket,
  customerDocumentsBucket: s3.customerDocumentsBucket,
  ingestionRepo: ecr.ingestionRepo,
  parseAndChunkRepo: ecr.parseAndChunkRepo,
  storeEmbeddingsRepo: ecr.storeEmbeddingsRepo,
  createAndStoreRepo: ecr.createAndStoreRepo,
  createCollectionsRepo: ecr.createCollectionsRepo,
  customerProfileTableName: 'CustomerProfile',
  customerVectorDBConfigTableName: 'CustomerVectorDBConfig',
  customerNotesTableName: 'CustomerNotes',
  instructionsTableName: 'Instructions',
  partsTableName: 'Parts',
  messageTableName: 'Message',
  conversationTableName: 'Conversation',
  customerMemoryTableName: 'CustomerMemory',
  vectorSyncPendingTableName: 'VectorSyncPending',
  customerApiKeyTableName: 'CustomerVendorApiKeys',
  customerApiUsageTableName: 'CustomerAIUsage',
  aiModelCatalogTableName: 'AIModelCatalog',
  systemApiKeysTableName: 'SystemApiKeys',
  systemApiKeyUsageTableName: 'SystemApiKeyUsage',
  customerPreferencesTableName: 'CustomerPreferences',
  reactAppAuth0ClientIds: '',
  adminPanelAuth0ClientIds: '',
  logRetention: RetentionDays.THREE_MONTHS,
});
const sfnStack = new StepFunctionsV2Stack(app, 'Sfn', {
  stage,
  ingestionQueue: sqs.ingestionQueue,
  deadLetterQueue: sqs.deadLetterQueue,
  parseAndChunkRepo: ecr.parseAndChunkRepo,
  parseAndChunkLambda: lambdaStack.parseAndChunkLambda,
  createAndStoreLambda: lambdaStack.createAndStoreLambda,
  logRetention: RetentionDays.THREE_MONTHS,
});

for (const stack of [lambdaStack, sfnStack]) {
  const resources = Template.fromStack(stack).toJSON().Resources as Record<string, any>;
  const functions = Object.entries(resources).filter(
    ([, r]) => r.Type === 'AWS::Lambda::Function' && String(r.Properties.FunctionName ?? '').startsWith('encoding-service-')
  );

  test(`${stack.stackName}: every encoding lambda's log group expires after 90 days`, () => {
    assert.ok(functions.length > 0);
    const retained = new Map<string, number>();
    for (const r of Object.values(resources).filter((r) => r.Type === 'Custom::LogRetention')) {
      const [, parts] = r.Properties.LogGroupName['Fn::Join'];
      const ref = parts.find((p: any) => p && typeof p === 'object' && 'Ref' in p);
      retained.set(ref?.Ref, r.Properties.RetentionInDays);
    }
    for (const [id, fn] of functions) {
      assert.equal(retained.get(id), 90, fn.Properties.FunctionName);
    }
  });

  test(`${stack.stackName}: no log group of the stack keeps events forever`, () => {
    for (const [id, r] of Object.entries(resources).filter(([, r]) => r.Type === 'AWS::Logs::LogGroup')) {
      assert.ok(Number(r.Properties.RetentionInDays) > 0, id);
    }
  });
}
