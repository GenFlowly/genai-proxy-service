// The index's Lambdas: what each may ask of AWS, that a worker never runs
// twice at once, and that no template holds the way into Postgres.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { STAGES } from '@genflowly/cdk-commons';
import { EcrStack } from '../lib/ecr-stack';
import { EVENTS_VISIBILITY, IndexDataStack, indexNames } from '../lib/index-data-stack';
import { INDEXER_TIMEOUT, IndexLambdaStack, IndexTables } from '../lib/index-lambda-stack';

const ACCOUNT = '111111111111';
const REGION = 'us-east-1';
const env = { account: ACCOUNT, region: REGION };
const SERVER = join(__dirname, '../../encoding-server');
const CALLS = JSON.parse(readFileSync(join(SERVER, 'tests/fixtures/index_aws_calls.json'), 'utf8')).lambdas;
const TABLES: IndexTables = {
  CONVERSATION_TABLE: 'Conversation', MESSAGE_TABLE: 'Message', CUSTOMER_MEMORY_TABLE: 'CustomerMemory',
  INSTRUCTIONS_TABLE: 'Instructions', PARTS_TABLE: 'Parts',
  CUSTOMER_PREFERENCES_TABLE: 'CustomerPreferences', CUSTOMER_API_KEY_TABLE: 'CustomerVendorApiKeys',
  CUSTOMER_VECTOR_DB_CONFIG_TABLE: 'CustomerVectorDBConfig', EMBEDDING_MODEL_REGISTRY_TABLE: 'EmbeddingModelRegistry',
  AI_MODEL_CATALOG_TABLE: 'AIModelCatalog', CUSTOMER_API_USAGE_TABLE: 'CustomerAIUsage',
  SYSTEM_API_KEYS_TABLE: 'SystemApiKeys', SYSTEM_API_KEY_USAGE_TABLE: 'SystemApiKeyUsage',
};
const WORKERS: Record<string, string> = { sweep: 'rate(30 minutes)', poll: 'rate(10 minutes)', embed: 'rate(5 minutes)' };

const list = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

for (const stage of [STAGES.BETA, STAGES.PROD]) {
  const app = new cdk.App();
  const data = new IndexDataStack(app, 'IndexData', { stage, env });
  const stack = new IndexLambdaStack(app, 'IndexLambda', {
    stage, env, indexRepo: new EcrStack(app, 'Ecr', { stage, env }).indexRepo, imageTag: 'index-abc1234',
    eventsQueue: data.eventsQueue, eventsDeadLetterQueue: data.eventsDeadLetterQueue, embeddingQueueTable: data.embeddingQueueTable,
    deployId: 'deploy-1', tables: TABLES,
    embeddingDefaultModels: '', sweepIntervalMinutes: 30, pollIntervalMinutes: 10, embedIntervalMinutes: 5,
    logRetention: RetentionDays.THREE_MONTHS,
  });
  const template = Template.fromStack(stack).toJSON();
  const resources = template.Resources as Record<string, any>;
  const dataResources = Template.fromStack(data).toJSON().Resources as Record<string, any>;
  const ofType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
  const names = indexNames(stage);
  const PARAMETER = `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${names.postgresParameter}`;

  // A value of the template with the other stack's exports and the pseudo parameters filled in.
  const plain = (value: any): any => {
    if (Array.isArray(value)) return value.map(plain);
    if (!value || typeof value !== 'object') return value;
    if ('Fn::Join' in value) return value['Fn::Join'][1].map(plain).join(value['Fn::Join'][0]);
    if (value.Ref === 'AWS::Partition') return 'aws';
    if ('Ref' in value) return `<${value.Ref}>`;
    if ('Fn::GetAtt' in value) return `<${value['Fn::GetAtt'].join('.')}>`;
    if ('Fn::ImportValue' in value) {
      const name = plain(value['Fn::ImportValue']) as string;
      const exported = /ExportsOutput(?:FnGetAtt|Ref)(\w+?)(?:Arn|QueueName)?[0-9A-F]{8}$/.exec(name)?.[1];
      const source = exported && Object.entries(dataResources).find(([id]) => exported.startsWith(id));
      const properties = source ? source[1].Properties : undefined;
      return properties ? `<${properties.QueueName ?? properties.TableName ?? properties.Name}>` : `<${name}>`;
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  };
  const functions = new Map(ofType('AWS::Lambda::Function')
    .filter(([, r]) => String(r.Properties.FunctionName ?? '').startsWith('encoding-service-'))
    .map(([id, r]) => [String(r.Properties.FunctionName).replace(`encoding-service-${stage}-index-`, '').replace(/-lambda$/, ''),
      { id, ...r.Properties }]));
  const statements = (name: string): any[] => {
    const role = functions.get(name)!.Role['Fn::GetAtt'][0];
    return ofType('AWS::IAM::Policy').filter(([, p]) => p.Properties.Roles.some((r: any) => r.Ref === role))
      .flatMap(([, p]) => plain(p.Properties.PolicyDocument.Statement));
  };
  // service -> resource -> its actions, of every statement of the Lambda's role.
  const allowed = (name: string) => {
    const out: Record<string, Record<string, string[]>> = {};
    for (const s of statements(name)) {
      assert.equal(s.Effect, 'Allow');
      for (const action of list<string>(s.Action)) for (const resource of list<string>(s.Resource)) {
        assert.ok(!action.includes('*') && resource !== '*', `${action} on ${resource}`);
        const [service, verb] = action.split(':');
        const actions = ((out[service] ??= {})[resource] ??= []);
        if (!actions.includes(verb)) actions.push(verb);
        actions.sort();
      }
    }
    return out;
  };

  test(`${stage}: the lambdas are the ones this test knows, on handlers that exist`, () => {
    assert.deepEqual([...functions.keys()].sort(), ['embed', 'events', 'heartbeat', 'poll', 'schema', 'status', 'sweep']);
    for (const [name, fn] of functions) {
      const [module, handler] = fn.ImageConfig.Command[0].replace('handlers.', '').split('.');
      assert.ok(existsSync(join(SERVER, 'handlers', `${module}.py`)), name);
      assert.match(readFileSync(join(SERVER, 'handlers', `${module}.py`), 'utf8'), new RegExp(`^def ${handler}\\(event\\b.*, context\\b.*\\)`, 'm'));
      assert.match(JSON.stringify(plain(fn.Code)), /index-abc1234/);
    }
  });

  for (const [name, lambda] of Object.entries({ events: 'indexer', sweep: 'sweep', poll: 'poll', embed: 'embed' })) {
    test(`${stage}: ${name} may do what its code does and nothing else`, () => {
      const { dynamodb, ...others } = allowed(name);
      const expected: Record<string, string[]> = {};
      for (const [what, actions] of Object.entries<string[]>(CALLS[lambda].dynamodb)) {
        const [variable, index] = what.split('/');
        const table = variable === 'EMBEDDING_QUEUE_TABLE'
          ? `<${names.embeddingQueueTable}>` : `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLES[variable as keyof IndexTables]}`;
        expected[index ? `${table}/index/${index}` : table] = [...actions].sort();
      }
      assert.deepEqual(dynamodb, expected);

      const queue = { [`<${names.eventsQueue}>`]: ['ChangeMessageVisibility', 'DeleteMessage', 'GetQueueAttributes', 'GetQueueUrl', 'ReceiveMessage', 'SendMessage'] };
      assert.deepEqual(others, {
        kms: { '<KMSKeyArn>': ['Decrypt'], '<SealingKMSKeyArn>': ['Decrypt'] },
        ssm: { [PARAMETER]: ['GetParameter'] },
        ...(name === 'events' && { sqs: queue }),
        ...(name === 'sweep' && { sqs: { [`<${names.eventsQueue}>`]: ['SendMessage'], [`<${names.eventsDeadLetterQueue}>`]: ['DeleteMessage', 'ReceiveMessage'] } }),
      });
    });
  }

  test(`${stage}: the schema lambda reads the one parameter and its own stack, and decrypts nothing else with the key`, () => {
    assert.deepEqual(allowed('schema'), {
      ssm: { [PARAMETER]: ['GetParameter'] },
      kms: { '<KMSKeyArn>': ['Decrypt'] },
      cloudformation: { [`arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/IndexLambda/*`]: ['DescribeStacks'] },
    });
    const decrypts = statements('schema').filter((s) => list(s.Action).includes('kms:Decrypt'));
    assert.deepEqual(decrypts.map((s) => s.Condition), [{ StringEquals: { 'kms:EncryptionContext:PARAMETER_ARN': PARAMETER } }]);
  });

  test(`${stage}: each lambda that needs Postgres is told the parameter's name, and the guide makes that one with that key`, () => {
    for (const [name, fn] of functions) {
      assert.equal(fn.Environment.Variables.INDEX_POSTGRES_PARAMETER,
        ['heartbeat', 'status'].includes(name) ? undefined : names.postgresParameter);
    }
    const guide = readFileSync(join(__dirname, '../../README.md'), 'utf8');
    const key = /^\s*alias: (.*),$/m.exec(readFileSync(join(__dirname, '../../genai-proxy-server-cdk/lib/kms-stack.ts'), 'utf8'))![1];
    assert.match(key, /vendor-api-key-encryption-key/);
    const command = guide.split('\n').find((line) => line.startsWith('aws ssm put-parameter') && line.includes(stage))!;
    assert.ok(command.includes(` --name ${names.postgresParameter} `), command);
    assert.ok(command.includes(` --key-id alias/gen-ai-proxy-service-${stage}-vendor-api-key-encryption-key `), command);
    assert.ok(command.includes(' --type SecureString ') && command.includes(' --tier Standard '), command);
  });

  test(`${stage}: the status lambda reads the queue table's rows by key and nothing else, and knows the modes the workers have`, () => {
    assert.deepEqual(CALLS.status, { dynamodb: { EMBEDDING_QUEUE_TABLE: ['GetItem', 'Query'] } });
    assert.deepEqual(allowed('status'), { dynamodb: { [`<${names.embeddingQueueTable}>`]: ['GetItem', 'Query'] } });
    // Whoever calls it in a loop takes no run from the indexer, and few reads from its table.
    assert.equal(functions.get('status')!.ReservedConcurrentExecutions, 2);
    const modes = (name: string) => functions.get(name)!.Environment.Variables.RAG_TYPE_MODES;
    assert.ok(modes('status'));
    for (const name of ['events', ...Object.keys(WORKERS)]) assert.equal(modes(name), modes('status'), name);
  });

  test(`${stage}: only the daily heartbeat and the sweep, which copies older vectors, list the customers with a cluster, and nobody scans another table`, () => {
    const table = (name: string) => `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${name}`;
    assert.deepEqual(allowed('heartbeat'), {
      dynamodb: {
        [table('CustomerVectorDBConfig')]: ['GetItem', 'Scan'], [table('SystemApiKeys')]: ['UpdateItem'],
        [`${table('SystemApiKeys')}/index/kindIndex`]: ['Query'],
      },
      kms: { '<KMSKeyArn>': ['Decrypt'], '<SealingKMSKeyArn>': ['Decrypt'] },
    });
    for (const name of functions.keys()) {
      const scanned = Object.entries(allowed(name).dynamodb ?? {}).filter(([, actions]) => actions.includes('Scan')).map(([arn]) => arn);
      assert.deepEqual(scanned, ['heartbeat', 'sweep'].includes(name) ? [table('CustomerVectorDBConfig')] : [], name);
    }
    const { id } = functions.get('heartbeat')!;
    const rules = ofType('AWS::Events::Rule').map(([, r]) => r.Properties).filter((r) => r.Targets.some((t: any) => t.Arn['Fn::GetAtt'][0] === id));
    assert.deepEqual(rules.map((r) => [r.ScheduleExpression, r.State]), [['rate(1 day)', 'ENABLED']]);
  });

  test(`${stage}: the template names the parameter and holds no address of Postgres`, () => {
    const text = JSON.stringify(template);
    assert.doesNotMatch(text, /postgres(ql)?:\/\/|RAG_POSTGRES_DSN|resolve:ssm|resolve:secretsmanager|SecretString/i);
    // The deploy workflows ask this one whether the stage has its database.
    assert.deepEqual(Object.keys(template.Outputs), ['IndexSchemaResult']);
    assert.equal(template.Outputs.IndexSchemaResult.Value['Fn::GetAtt'][1], 'result');
    for (const [name, workflow] of [['development', 'dev'], ['production', 'prod']]) {
      const steps = readFileSync(join(__dirname, `../../.github/workflows/${workflow}-encoding-server.yml`), 'utf8');
      assert.ok(steps.includes("OutputKey=='IndexSchemaResult'") && steps.includes(`::warning title=No search on ${name}::`), name);
      assert.ok(!/^\s+if: .*(vars|secrets)\./m.test(steps), `${name}: no setting decides whether the index is deployed`);
    }
    // A person watches Grafana: what CloudWatch mails nobody reads, and each of these costs by the month.
    for (const type of ['AWS::CloudWatch::Alarm', 'AWS::SNS::Topic', 'AWS::SNS::Subscription', 'AWS::SecretsManager::Secret']) {
      assert.deepEqual(ofType(type), [], type);
    }
    const schema = readFileSync(join(SERVER, 'handlers/index_schema_lambda.py'), 'utf8');
    for (const result of ['ready', 'not_configured']) assert.ok(schema.includes(`_result("${result}")`), result);
  });

  for (const [name, rate] of Object.entries(WORKERS)) {
    test(`${stage}: ${name} runs on its schedule, one at a time, and a run is never repeated`, () => {
      const fn = functions.get(name)!;
      assert.equal(fn.ReservedConcurrentExecutions, 1);
      assert.equal(fn.Timeout, 900);
      const invoke = ofType('AWS::Lambda::EventInvokeConfig').map(([, r]) => r.Properties).find((p) => p.FunctionName.Ref === fn.id);
      assert.deepEqual([invoke.MaximumRetryAttempts, invoke.MaximumEventAgeInSeconds], [0, 60]);
      const rules = ofType('AWS::Events::Rule').map(([, r]) => r.Properties)
        .filter((r) => r.Targets.some((t: any) => t.Arn['Fn::GetAtt'][0] === fn.id));
      assert.deepEqual(rules.map((r) => [r.ScheduleExpression, r.State, r.Targets[0].RetryPolicy]),
        [[rate, 'ENABLED', { MaximumEventAgeInSeconds: 60, MaximumRetryAttempts: 0 }]]);
    });
  }

  test(`${stage}: the indexer takes the events under the role the queue believes, and gives back only what failed`, () => {
    const fn = functions.get('events')!;
    assert.equal(resources[fn.Role['Fn::GetAtt'][0]].Properties.RoleName, names.indexerRole);
    // The sweeper returns the dead letters, under the other name the queue believes.
    const sweep = functions.get('sweep')!;
    assert.equal(resources[sweep.Role['Fn::GetAtt'][0]].Properties.RoleName, names.sweepRole);
    assert.deepEqual(sweep.Environment.Variables.INDEX_EVENTS_QUEUE_URL, fn.Environment.Variables.INDEX_EVENTS_QUEUE_URL);
    assert.equal(plain(sweep.Environment.Variables.INDEX_EVENTS_DLQ_URL), `<${names.eventsDeadLetterQueue}>`);
    const [[, mapping], ...others] = ofType('AWS::Lambda::EventSourceMapping');
    assert.equal(others.length, 0);
    assert.equal(plain(mapping.Properties.EventSourceArn), `<${names.eventsQueue}>`);
    assert.deepEqual(mapping.Properties.FunctionResponseTypes, ['ReportBatchItemFailures']);
    assert.equal(mapping.Properties.ScalingConfig.MaximumConcurrency, 5);
    assert.equal(mapping.Properties.BatchSize, 1, 'an event that hangs has no other with it');
    assert.equal(fn.Timeout, INDEXER_TIMEOUT.toSeconds());
    assert.ok(INDEXER_TIMEOUT.toSeconds() < EVENTS_VISIBILITY.toSeconds());
  });

  test(`${stage}: every deploy makes the tables that are missing, before any lambda gets its code`, () => {
    const [[id, schema], ...others] = ofType('Custom::IndexSchema');
    assert.equal(others.length, 0);
    // CloudFormation calls a custom resource only when a property of it is another one.
    assert.deepEqual([schema.Properties.image, schema.Properties.deploy], ['index-abc1234', 'deploy-1']);
    assert.match(readFileSync(join(__dirname, '../bin/cdk.ts'), 'utf8'), /^    deployId: new Date\(\)\.toISOString\(\),$/m);
    for (const name of ['events', ...Object.keys(WORKERS)]) {
      assert.ok(resources[functions.get(name)!.id].DependsOn.includes(id), name);
    }
  });

  test(`${stage}: only the schedules, the queue and the deploy call a lambda, and the proxy the one for the status`, () => {
    const others = ofType('AWS::Lambda::Permission').map(([, r]) => plain(r.Properties)).filter((permission) => {
      if (permission.Principal !== 'events.amazonaws.com') return true;
      assert.ok(permission.SourceArn);
      return false;
    });
    assert.deepEqual(others, [{
      Action: 'lambda:InvokeFunction', FunctionName: `<${functions.get('status')!.id}.Arn>`,
      Principal: `arn:aws:iam::${ACCOUNT}:user/${names.proxyUser}`,
    }]);
    assert.equal(ofType('AWS::Lambda::Url').length, 0);
  });

  test(`${stage}: the dashboard charts every Lambda and both queues by their names`, () => {
    const dashboard = JSON.parse(readFileSync(join(__dirname, `../../observability/grafana/index-write-path-${stage}.json`), 'utf8'));
    const targets = dashboard.panels.flatMap((row: any) => row.panels.flatMap((panel: any) => panel.targets));
    const charted = (dimension: string) => new Set(targets.flatMap((target: any) => target.dimensions?.[dimension] ?? []));
    assert.deepEqual(charted('FunctionName'), new Set([...functions.values()].map((fn) => fn.FunctionName)));
    assert.deepEqual(charted('QueueName'), new Set([names.eventsQueue, names.eventsDeadLetterQueue]));
    const logs = new Set([...functions.values()].map((fn) => `/aws/lambda/${fn.FunctionName}`));
    const read = targets.flatMap((target: any) => (target.logGroups ?? []).map((group: any) => group.name));
    assert.ok(read.length > 0);
    assert.deepEqual(read.filter((name: string) => !logs.has(name)), []);
  });

  test(`${stage}: every log expires after 90 days`, () => {
    const kept = new Map(ofType('Custom::LogRetention').map(([, r]) =>
      [plain(r.Properties.LogGroupName), r.Properties.RetentionInDays]));
    for (const [name, fn] of functions) assert.equal(kept.get(`/aws/lambda/<${fn.id}>`), 90, name);
    for (const [id, group] of ofType('AWS::Logs::LogGroup')) assert.equal(group.Properties.RetentionInDays, 90, id);
  });
}

test('both stages can be deployed by hand, production from main only', () => {
  for (const name of ['dev-encoding-server', 'prod-encoding-server', 'dev-proxy-server', 'prod-proxy-server']) {
    const file = join(__dirname, `../../.github/workflows/${name}.yml`);
    const workflow = readFileSync(file, 'utf8');
    assert.match(workflow, /^  workflow_dispatch:/m, name);
    if (name.startsWith('prod-')) assert.match(workflow, /^    if: github\.ref == 'refs\/heads\/main'/m, name);
  }
});

// CloudFormation refuses to take an export away while another stack imports it.
test("development's Lambda stack lets go of the old secrets before the data stack takes their exports away", () => {
  const steps = readFileSync(join(__dirname, '../../.github/workflows/dev-encoding-server.yml'), 'utf8');
  const alone = steps.indexOf('cdk deploy encoding-service-IndexLambdaStack --exclusively');
  const all = steps.indexOf('cdk deploy encoding-service-S3Stack encoding-service-IndexDataStack');
  assert.ok(alone > 0 && alone < all);
});
