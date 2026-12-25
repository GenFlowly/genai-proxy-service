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
import { RetentionDays } from 'aws-cdk-lib/aws-logs';

const ACCOUNT = '111111111111';
const REGION = 'us-east-1';
const USAGE_TABLE_ARN = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/CustomerAIUsage`;

// Environment-agnostic, as bin/cdk.ts builds the stacks.
const app = new cdk.App();
const stage = STAGES.PROD;
const ecr = new EcrStack(app, 'Ecr', { stage });
const s3 = new S3Stack(app, 'S3', { stage });
const sqs = new SqsStack(app, 'Sqs', { stage });
const lambdaStackProps = {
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
  reactAppAuth0ClientIds: 'web-client-id',
  adminPanelAuth0ClientIds: 'admin-client-id',
  logRetention: RetentionDays.THREE_MONTHS,
};
const lambdaStack = new LambdaStack(app, 'Lambda', lambdaStackProps);
const apiTemplate = Template.fromStack(
  new ApiGatewayStack(app, 'Api', {
    stage,
    ingestNotesLambda: lambdaStack.ingestNotesLambda,
    createCollectionsLambda: lambdaStack.createCollectionsLambda,
    auth0Domain: 'example.auth0.com',
    createCollectionsThrottle: { rateLimit: 5, burstLimit: 10 },
    throttle: { rateLimit: 50, burstLimit: 100 },
    logRetention: RetentionDays.THREE_MONTHS,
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

for (const name of ['create-collections']) {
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

// UA-709: an audit trail of who called which route, a stage-wide throttle,
// and no browser origin allowed to read responses.
test('the stage logs every call without bodies or query strings, to a log group that expires', () => {
  const stage = Object.values<any>(apiTemplate.Resources).find((r) => r.Type === 'AWS::ApiGatewayV2::Stage');
  const settings = stage.Properties.AccessLogSettings;
  assert.ok(settings?.DestinationArn, JSON.stringify(stage.Properties));
  const format = JSON.parse(settings.Format);
  assert.equal(format.requestId, '$context.requestId');
  assert.equal(format.routeKey, '$context.routeKey');
  assert.equal(format.status, '$context.status');
  assert.equal(format.sub, '$context.authorizer.claims.sub');
  assert.doesNotMatch(settings.Format, /\$input|querystring|requestOverride|\$context\.path/i);
  const groupId = settings.DestinationArn['Fn::GetAtt'][0];
  assert.equal(apiTemplate.Resources[groupId].Type, 'AWS::Logs::LogGroup');
  assert.equal(apiTemplate.Resources[groupId].Properties.RetentionInDays, 90);
});

test('every route is throttled by the stage default', () => {
  const stage = Object.values<any>(apiTemplate.Resources).find((r) => r.Type === 'AWS::ApiGatewayV2::Stage');
  assert.deepEqual(stage.Properties.DefaultRouteSettings, { ThrottlingBurstLimit: 100, ThrottlingRateLimit: 50 });
});

test('the API answers no CORS preflight and allows no origin', () => {
  const apis = Object.values<any>(apiTemplate.Resources).filter((r) => r.Type === 'AWS::ApiGatewayV2::Api');
  assert.equal(apis.length, 1);
  assert.equal(apis[0].Properties.CorsConfiguration, undefined);
  assert.equal(routes.filter((r) => String(r.RouteKey).startsWith('OPTIONS')).length, 0);
});

test('the lambdas that resolve a caller map its azp with the proxy client ids', () => {
  for (const name of ['ingest-notes', 'create-collections']) {
    const variables = functionResource(name).Properties.Environment.Variables;
    assert.equal(variables.AUTH0_REACT_APP_CLIENT_IDS, 'web-client-id', name);
    assert.equal(variables.AUTH0_ADMIN_PANEL_CLIENT_IDS, 'admin-client-id', name);
    assert.equal(variables.CUSTOMER_PROFILE_TABLE_NAME, 'CustomerProfile', name);
  }
});

// /purge-vectors reported deletions it never made (UA-725); nothing called it.
test('no route or lambda purges vectors', () => {
  assert.equal(route('POST /purge-vectors'), undefined);
  const names = Object.values<any>(template.Resources)
    .filter((r) => r.Type === 'AWS::Lambda::Function')
    .map((r) => String(r.Properties.FunctionName));
  assert.deepEqual(names.filter((n) => n.includes('purge')), []);
  const commands = Object.values<any>(template.Resources)
    .filter((r) => r.Type === 'AWS::Lambda::Function')
    .flatMap((r) => r.Properties.ImageConfig?.Command ?? []);
  assert.deepEqual(commands.filter((c: string) => c.includes('purge')), []);
});

test('the removed ingest-email and purge-vectors ARNs stay exported under the names the deployed API stack imports (UA-695, UA-725)', () => {
  const expected: Record<string, string> = {
    [STAGES.BETA]: 'development',
    [STAGES.PROD]: 'production',
  };
  const imported: Record<string, string[]> = {
    [STAGES.BETA]: [
      'ExportsOutputFnGetAttencodingservicedevelopmentingestemaillambda86FACD7DArn76A20F19:ingest-email',
      'ExportsOutputFnGetAttencodingservicedevelopmentpurgevectorslambda9079C45AArn0BD5AFE4:purge-vectors',
    ],
    [STAGES.PROD]: [
      'ExportsOutputFnGetAttencodingserviceproductioningestemaillambda41210CD4Arn381CADF0:ingest-email',
      'ExportsOutputFnGetAttencodingserviceproductionpurgevectorslambda7D633798Arn70944BF1:purge-vectors',
    ],
  };
  for (const st of [STAGES.BETA, STAGES.PROD]) {
    const stageApp = new cdk.App();
    const stageEcr = new EcrStack(stageApp, 'Ecr', { stage: st });
    const stageS3 = new S3Stack(stageApp, 'S3', { stage: st });
    const stageSqs = new SqsStack(stageApp, 'Sqs', { stage: st });
    const stack = new LambdaStack(stageApp, 'encoding-service-LambdaStack', {
      ...(lambdaStackProps as any),
      stage: st,
      ingestionQueue: stageSqs.ingestionQueue,
      rawEmailBucket: stageS3.rawEmailBucket,
      customerDocumentsBucket: stageS3.customerDocumentsBucket,
      ingestionRepo: stageEcr.ingestionRepo,
      parseAndChunkRepo: stageEcr.parseAndChunkRepo,
      storeEmbeddingsRepo: stageEcr.storeEmbeddingsRepo,
      createAndStoreRepo: stageEcr.createAndStoreRepo,
      createCollectionsRepo: stageEcr.createCollectionsRepo,
    });
    const outputs = Template.fromStack(stack).toJSON().Outputs ?? {};
    for (const entry of imported[st]) {
      const [outputId, name] = entry.split(':');
      const output = outputs[outputId];
      assert.ok(output, `${st}: ${outputId} is still an output`);
      assert.equal(output.Export.Name, `encoding-service-LambdaStack:${outputId}`);
      assert.deepEqual(output.Value, {
        'Fn::Sub': `arn:\${AWS::Partition}:lambda:\${AWS::Region}:\${AWS::AccountId}:function:encoding-service-${expected[st]}-${name}-lambda`,
      });
    }
    assert.equal(
      Object.values<any>(Template.fromStack(stack).toJSON().Resources).filter(
        (r) => r.Type === 'AWS::Lambda::Function' && /ingest-email|purge-vectors/.test(JSON.stringify(r.Properties.FunctionName ?? ''))
      ).length,
      0,
      `${st}: no ingest-email or purge-vectors function exists`
    );
  }
});
