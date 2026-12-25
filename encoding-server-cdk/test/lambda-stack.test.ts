import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { EcrStack } from '../lib/ecr-stack';
import { S3Stack } from '../lib/s3-stack';
import { SqsStack } from '../lib/sqs-stack';
import { LambdaStack } from '../lib/lambda-stack';
import { ApiGatewayStack } from '../lib/apigateway-stack';

const ACCOUNT = '111111111111';
const REGION = 'us-east-1';
const USAGE_TABLE_ARN = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/CustomerAIUsage`;

// Environment-agnostic, as bin/cdk.ts builds the stacks.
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
});
const apiTemplate = Template.fromStack(
  new ApiGatewayStack(app, 'Api', {
    stage,
    ingestNotesLambda: lambdaStack.ingestNotesLambda,
    createCollectionsLambda: lambdaStack.createCollectionsLambda,
    purgeVectorsLambda: lambdaStack.purgeVectorsLambda,
    auth0Domain: 'example.auth0.com',
    createCollectionsThrottle: { rateLimit: 5, burstLimit: 10 },
  })
).toJSON();
const template = Template.fromStack(lambdaStack).toJSON();

// Resolves the pseudo-parameter refs and joins a fromTableName ARN carries.
function resolve(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(resolve);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if ('Fn::Join' in obj) {
      const [sep, parts] = obj['Fn::Join'] as [string, unknown[]];
      return parts.map(resolve).join(sep);
    }
    if ('Ref' in obj) {
      const pseudo: Record<string, string> = {
        'AWS::Partition': 'aws',
        'AWS::Region': REGION,
        'AWS::AccountId': ACCOUNT,
        'AWS::URLSuffix': 'amazonaws.com',
      };
      return pseudo[obj.Ref as string] ?? obj;
    }
  }
  return value;
}

const list = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

type Statement = {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: unknown;
};

function functionResource(name: string): Record<string, any> {
  const fn = Object.values<any>(template.Resources).find(
    (r) =>
      r.Type === 'AWS::Lambda::Function' &&
      r.Properties.FunctionName === `encoding-service-production-${name}-lambda`
  );
  assert.ok(fn, `no lambda named ${name}`);
  return fn;
}

// Every statement of every policy attached to the lambda's role, including
// the managed policies CDK splits an oversized inline policy into.
function roleStatements(name: string): Statement[] {
  const roleId = functionResource(name).Properties.Role['Fn::GetAtt'][0];
  return Object.values<any>(template.Resources)
    .filter(
      (r) =>
        ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(r.Type) &&
        (r.Properties.Roles ?? []).some((role: any) => role.Ref === roleId)
    )
    .flatMap((p) => p.Properties.PolicyDocument.Statement)
    .map((s: Statement) => ({ ...s, Resource: resolve(s.Resource) }));
}

function tableActions(name: string, tableArn: string): string[] {
  return roleStatements(name)
    .filter(
      (s) =>
        s.Effect === 'Allow' &&
        !s.Condition &&
        list(s.Resource as string | string[]).includes(tableArn)
    )
    .flatMap((s) => list(s.Action));
}

const usageTableActions = (name: string) => tableActions(name, USAGE_TABLE_ARN);

// Lambdas whose Milvus calls or embedding calls are counted in the
// customer's CustomerAIUsage rollup with an UpdateItem per write
// (encoding_library.utils.usage_tracking).
const USAGE_WRITERS = [
  'create-and-store',
  'poll-voyage-batches',
  'create-collections',
  'purge-vectors',
];

for (const name of USAGE_WRITERS) {
  test(`${name} may UpdateItem on CustomerAIUsage, any customer's key`, () => {
    const actions = usageTableActions(name);
    assert.ok(
      actions.includes('dynamodb:UpdateItem'),
      `${name} role allows only [${actions.join(', ')}] on ${USAGE_TABLE_ARN}`
    );
  });
}

for (const name of ['create-collections', 'purge-vectors']) {
  test(`${name} gets UpdateItem alone on CustomerAIUsage`, () => {
    assert.deepEqual(usageTableActions(name), ['dynamodb:UpdateItem']);
  });

  test(`${name} writes the table its grant names`, () => {
    const variables =
      functionResource(name).Properties.Environment.Variables ?? {};
    assert.equal(variables.CUSTOMER_API_USAGE_TABLE, 'CustomerAIUsage');
  });
}

const tableArn = (table: string) =>
  `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${table}`;

test('create-and-store may read and stamp Parts rows as it does Instructions rows', () => {
  const parts = tableActions('create-and-store', tableArn('Parts')).sort();
  assert.ok(
    parts.includes('dynamodb:GetItem') && parts.includes('dynamodb:UpdateItem'),
    parts.join(', ')
  );
  assert.deepEqual(
    parts,
    tableActions('create-and-store', tableArn('Instructions')).sort()
  );
});

const routes = Object.values(apiTemplate.Resources as Record<string, { Type: string; Properties: Record<string, unknown> }>)
  .filter((r) => r.Type === 'AWS::ApiGatewayV2::Route')
  .map((r) => r.Properties);
const route = (key: string) => routes.find((r) => r.RouteKey === key);

test('POST /encode-parts reaches the ingest handler that takes instructions, behind the JWT authorizer', () => {
  const parts = route('POST /encode-parts');
  assert.ok(parts, routes.map((r) => r.RouteKey).join(', '));
  assert.equal(parts.AuthorizationType, 'JWT');
  assert.deepEqual(parts.Target, route('POST /encode-instructions')?.Target);
  assert.deepEqual(parts.AuthorizerId, route('POST /encode-instructions')?.AuthorizerId);
});

// Stored vendor keys (UA-510): the lambdas that read one may decrypt with the
// proxy's vendor-key KMS key alone, and no lambda may use KMS on every key.
const VENDOR_KEY = { 'Fn::ImportValue': 'KMSKeyArn' };
// A key sealed on a device (UA-635) opens with the sealing key, so the readers hold both.
const SEALING_KEY = { 'Fn::ImportValue': 'SealingKMSKeyArn' };
const VENDOR_KEY_READERS = [
  'parse-and-chunk',
  'create-and-store',
  'poll-voyage-batches',
  'accumulate-voyage-notes',
  'create-collections',
  'purge-vectors',
  'zilliz-heartbeat',
];

const kmsStatements = (statements: Statement[]) =>
  statements.filter((s) => list(s.Action).some((a) => a.startsWith('kms:')));

for (const name of VENDOR_KEY_READERS) {
  test(`${name} decrypts with the vendor-key and sealing KMS keys and no other`, () => {
    assert.deepEqual(
      kmsStatements(roleStatements(name)).map((s) => ({ Effect: s.Effect, Action: s.Action, Resource: s.Resource })),
      [{ Effect: 'Allow', Action: 'kms:Decrypt', Resource: [VENDOR_KEY, SEALING_KEY] }]
    );
  });
}

test('no policy in the stack allows KMS on every key', () => {
  const statements = Object.values<any>(template.Resources)
    .filter((r) => ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(r.Type))
    .flatMap((p) => p.Properties.PolicyDocument.Statement as Statement[]);
  const wide = kmsStatements(statements).filter((s) => list(resolve(s.Resource) as unknown).includes('*'));
  assert.deepEqual(wide, []);
});

// Email has no source table, so its text would ride SQS, the execution
// history and the dead-letter queue (UA-695): nothing ingests it.
test('no route or lambda ingests email', () => {
  assert.equal(route('POST /encode-email'), undefined, routes.map((r) => r.RouteKey).join(', '));
  const names = Object.values<any>(template.Resources)
    .filter((r) => r.Type === 'AWS::Lambda::Function')
    .map((r) => String(r.Properties.FunctionName));
  assert.deepEqual(names.filter((n) => n.includes('email')), []);
  const commands = Object.values<any>(template.Resources)
    .filter((r) => r.Type === 'AWS::Lambda::Function')
    .flatMap((r) => r.Properties.ImageConfig?.Command ?? []);
  assert.deepEqual(commands.filter((c: string) => c.includes('ingest_email')), []);
});

// Each call can define shared collections on a cluster (UA-698).
test('POST /create-collections has its own throttle on the stage', () => {
  const stages = Object.values<any>(apiTemplate.Resources).filter((r) => r.Type === 'AWS::ApiGatewayV2::Stage');
  assert.equal(stages.length, 1);
  assert.deepEqual(stages[0].Properties.RouteSettings?.['POST /create-collections'], {
    ThrottlingRateLimit: 5,
    ThrottlingBurstLimit: 10,
  });
  assert.ok(route('POST /create-collections'));
});
