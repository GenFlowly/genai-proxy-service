// IamPolicyTest (UA-708): each lambda role holds the DynamoDB operations its
// code performs on the tables that hold every customer's secrets and
// profiles, and kms:Decrypt only where the code decrypts. A grant that
// widens (a Scan, a table-wide read helper, a new decrypt role) fails here.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { EcrStack } from '../lib/ecr-stack';
import { S3Stack } from '../lib/s3-stack';
import { SqsStack } from '../lib/sqs-stack';
import { LambdaStack } from '../lib/lambda-stack';
import { StepFunctionsV2Stack } from '../lib/stepfunctions-v2-stack';

const ACCOUNT = '111111111111';
const REGION = 'us-east-1';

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
const templates = [Template.fromStack(lambdaStack).toJSON(), Template.fromStack(sfnStack).toJSON()];

type Statement = { Effect: string; Action: string | string[]; Resource: unknown; Condition?: unknown };

const list = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

function resolve(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(resolve);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if ('Fn::Join' in obj) {
      const [sep, parts] = obj['Fn::Join'] as [string, unknown[]];
      return parts.map(resolve).join(sep);
    }
    if ('Ref' in obj) {
      const pseudo: Record<string, string> = { 'AWS::Partition': 'aws', 'AWS::Region': REGION, 'AWS::AccountId': ACCOUNT };
      return pseudo[obj.Ref as string] ?? obj;
    }
  }
  return value;
}

const tableArn = (table: string) => `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${table}`;

// Lambda name (encoding-service-production-<name>[-lambda]) -> its role's statements.
function roles(): Map<string, Statement[]> {
  const out = new Map<string, Statement[]>();
  for (const template of templates) {
    const resources = Object.values<any>(template.Resources);
    for (const fn of resources.filter((r) => r.Type === 'AWS::Lambda::Function')) {
      const name = String(fn.Properties.FunctionName ?? '');
      if (!name.startsWith('encoding-service-production-')) continue;
      const roleId = fn.Properties.Role['Fn::GetAtt'][0];
      const statements = resources
        .filter(
          (r) =>
            ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(r.Type) &&
            (r.Properties.Roles ?? []).some((role: any) => role.Ref === roleId)
        )
        .flatMap((p) => p.Properties.PolicyDocument.Statement as Statement[])
        .map((s) => ({ ...s, Resource: resolve(s.Resource) }));
      out.set(name.replace('encoding-service-production-', '').replace(/-lambda$/, ''), statements);
    }
  }
  return out;
}

const ROLES = roles();

// The DynamoDB actions a role is allowed on exactly this resource ARN.
function actionsOn(name: string, arn: string): string[] {
  const statements = ROLES.get(name);
  assert.ok(statements, `no lambda named ${name}; have ${[...ROLES.keys()].join(', ')}`);
  return [
    ...new Set(
      statements
        .filter((s) => s.Effect === 'Allow' && list(s.Resource as string | string[]).includes(arn))
        .flatMap((s) => list(s.Action))
        .filter((a) => a.startsWith('dynamodb:'))
    ),
  ].sort();
}

// Every DynamoDB action any role holds on the table or one of its indexes.
function actionsOnTableOrIndex(name: string, table: string): string[] {
  const base = tableArn(table);
  return [
    ...new Set(
      (ROLES.get(name) ?? [])
        .filter(
          (s) =>
            s.Effect === 'Allow' &&
            list(s.Resource as string | string[]).some((r) => typeof r === 'string' && (r === base || r.startsWith(`${base}/`)))
        )
        .flatMap((s) => list(s.Action))
    ),
  ].sort();
}

test('the lambdas are the ones this test knows', () => {
  assert.deepEqual([...ROLES.keys()].sort(), [
    'accumulate-voyage-notes',
    'create-and-store',
    'create-collections',
    'ingest-notes',
    'parse-and-chunk',
    'poll-voyage-batches',
    'trigger-lambda-v2',
    'zilliz-heartbeat',
  ]);
});

const VENDOR_KEY_READERS = ['parse-and-chunk', 'create-and-store', 'poll-voyage-batches', 'accumulate-voyage-notes'];

test("a vendor-key reader gets one customer's row (GetItem), never a Scan of everyone's keys", () => {
  for (const name of ROLES.keys()) {
    const actions = actionsOnTableOrIndex(name, 'CustomerVendorApiKeys');
    assert.deepEqual(actions, VENDOR_KEY_READERS.includes(name) ? ['dynamodb:GetItem'] : [], name);
  }
});

test("usage rollups are added to per customer and read by key, never scanned, since a Scan lists every customer (UA-708)", () => {
  for (const name of ROLES.keys()) {
    const actions = actionsOnTableOrIndex(name, 'CustomerAIUsage');
    assert.ok(actions.every((a) => ['dynamodb:UpdateItem', 'dynamodb:BatchGetItem'].includes(a)), `${name}: ${actions}`);
  }
  for (const name of ['create-and-store', 'poll-voyage-batches']) {
    assert.ok(actionsOnTableOrIndex(name, 'CustomerAIUsage').includes('dynamodb:UpdateItem'), name);
  }
});

test('a profile is read by its key (GetItem on (sub, client), Query on sub), never scanned', () => {
  for (const name of ['ingest-notes', 'create-collections']) {
    assert.deepEqual(actionsOn(name, tableArn('CustomerProfile')), ['dynamodb:GetItem', 'dynamodb:Query'], name);
  }
  for (const name of ROLES.keys()) {
    const actions = actionsOnTableOrIndex(name, 'CustomerProfile');
    assert.ok(!actions.some((a) => a === 'dynamodb:Scan' || a === 'dynamodb:*'), `${name}: ${actions}`);
  }
});

test('vector DB credentials are read per customer; only the daily heartbeat lists the customers with one', () => {
  const expected: Record<string, string[]> = {
    'create-and-store': ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
    'poll-voyage-batches': ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
    'create-collections': ['dynamodb:GetItem'],
    'zilliz-heartbeat': ['dynamodb:GetItem', 'dynamodb:Scan'],
  };
  for (const name of ROLES.keys()) {
    assert.deepEqual(actionsOnTableOrIndex(name, 'CustomerVectorDBConfig'), expected[name] ?? [], name);
  }
});

test('platform keys are read through their kind index, never by a table read or Scan', () => {
  for (const name of ROLES.keys()) {
    const table = actionsOn(name, tableArn('SystemApiKeys'));
    assert.ok(table.every((a) => a === 'dynamodb:UpdateItem'), `${name}: ${table}`);
    const all = actionsOnTableOrIndex(name, 'SystemApiKeys');
    const index = actionsOn(name, `${tableArn('SystemApiKeys')}/index/kindIndex`);
    assert.deepEqual(
      all.filter((a) => a !== 'dynamodb:UpdateItem'),
      index.filter((a) => a !== 'dynamodb:UpdateItem'),
      name
    );
    assert.ok(index.every((a) => a === 'dynamodb:Query'), `${name}: ${index}`);
  }
});

test('create-and-store reads and stamps the rows it indexes, nothing more', () => {
  for (const table of ['CustomerNotes', 'Instructions', 'Parts']) {
    assert.deepEqual(actionsOn('create-and-store', tableArn(table)), ['dynamodb:GetItem', 'dynamodb:UpdateItem'], table);
  }
});

test("notes are read one by one or through the pending index, never by a Scan of every customer's notes", () => {
  const notes = tableArn('CustomerNotes');
  assert.deepEqual(actionsOn('poll-voyage-batches', notes), ['dynamodb:GetItem', 'dynamodb:UpdateItem']);
  assert.deepEqual(actionsOn('accumulate-voyage-notes', notes), ['dynamodb:UpdateItem']);
  assert.deepEqual(actionsOn('accumulate-voyage-notes', `${notes}/index/embedding-status-index`), ['dynamodb:Query']);
  for (const name of ROLES.keys()) {
    const actions = actionsOnTableOrIndex(name, 'CustomerNotes');
    assert.ok(!actions.some((a) => ['dynamodb:Scan', 'dynamodb:*', 'dynamodb:BatchWriteItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem'].includes(a)), `${name}: ${actions}`);
  }
});

// The roles whose code decrypts: vendor keys (vendor_keys, platform_keys) or
// vector DB credentials (vector_db, platform_vector_db), sealed or not.
const DECRYPTERS = [
  'accumulate-voyage-notes',
  'create-and-store',
  'create-collections',
  'parse-and-chunk',
  'poll-voyage-batches',
  'zilliz-heartbeat',
];

test('kms:Decrypt is held by the roles whose code decrypts, and no other', () => {
  const holders = [...ROLES.entries()]
    .filter(([, statements]) =>
      statements.some((s) => s.Effect === 'Allow' && list(s.Action).some((a) => a === 'kms:Decrypt' || a === 'kms:*'))
    )
    .map(([name]) => name)
    .sort();
  assert.deepEqual(holders, DECRYPTERS);
});
