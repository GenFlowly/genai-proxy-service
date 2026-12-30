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
  const data = new IndexDataStack(app, 'IndexData', { stage, env, alertEmails: '' });
  const stack = new IndexLambdaStack(app, 'IndexLambda', {
    stage, env, indexRepo: new EcrStack(app, 'Ecr', { stage, env }).indexRepo, imageTag: 'index-abc1234',
    eventsQueue: data.eventsQueue, eventsDeadLetterQueue: data.eventsDeadLetterQueue, embeddingQueueTable: data.embeddingQueueTable,
    postgresOwnerSecret: data.postgresOwnerSecret, postgresWriterSecret: data.postgresWriterSecret, tables: TABLES,
    embeddingDefaultModels: '', sweepIntervalMinutes: 30, pollIntervalMinutes: 10, embedIntervalMinutes: 5,
    logRetention: RetentionDays.THREE_MONTHS,
  });
  const template = Template.fromStack(stack).toJSON();
  const resources = template.Resources as Record<string, any>;
  const dataResources = Template.fromStack(data).toJSON().Resources as Record<string, any>;
  const ofType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
  const names = indexNames(stage);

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
        secretsmanager: { [`<${names.postgresWriterSecret}>`]: ['GetSecretValue'] },
        ...(name === 'events' && { sqs: queue }),
        ...(name === 'sweep' && { sqs: { [`<${names.eventsQueue}>`]: ['SendMessage'], [`<${names.eventsDeadLetterQueue}>`]: ['DeleteMessage', 'ReceiveMessage'] } }),
      });
    });
  }

  test(`${stage}: the schema lambda reads the owner's secret and its own stack, and no other lambda reads that secret`, () => {
    assert.deepEqual(allowed('schema'), {
      secretsmanager: { [`<${names.postgresOwnerSecret}>`]: ['GetSecretValue'] },
      cloudformation: { [`arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/IndexLambda/*`]: ['DescribeStacks'] },
    });
    for (const [name, fn] of functions) {
      assert.equal(plain(fn.Environment.Variables.INDEX_POSTGRES_SECRET_ID), ['heartbeat', 'status'].includes(name) ? undefined
        : `<${name === 'schema' ? names.postgresOwnerSecret : names.postgresWriterSecret}>`);
    }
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

  test(`${stage}: the template names the secrets and holds no address of Postgres`, () => {
    const text = JSON.stringify(template);
    assert.doesNotMatch(text, /postgres(ql)?:\/\/|RAG_POSTGRES_DSN|resolve:secretsmanager|SecretString/i);
    // The deploy workflows ask this one whether the stage has its database.
    assert.deepEqual(Object.keys(template.Outputs), ['IndexSchemaResult']);
    assert.equal(template.Outputs.IndexSchemaResult.Value['Fn::GetAtt'][1], 'result');
    for (const [name, workflow] of [['development', 'dev'], ['production', 'prod']]) {
      const steps = readFileSync(join(__dirname, `../../.github/workflows/${workflow}-encoding-server.yml`), 'utf8');
      assert.ok(steps.includes("OutputKey=='IndexSchemaResult'") && steps.includes(`::warning title=No search on ${name}::`), name);
      assert.ok(!/^\s+if: .*(vars|secrets)\./m.test(steps), `${name}: no setting decides whether the index is deployed`);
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

  test(`${stage}: the tables are made on every new image, before any lambda gets its code`, () => {
    const [[id, schema], ...others] = ofType('Custom::IndexSchema');
    assert.equal(others.length, 0);
    assert.equal(schema.Properties.image, 'index-abc1234');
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

  const alarms = new Map(ofType('AWS::CloudWatch::Alarm').map(([, r]) =>
    [String(r.Properties.AlarmName).replace(`encoding-service-${stage}-`, ''), r.Properties]));

  test(`${stage}: a run that fails and one that is cut off raise an alarm, for each lambda`, () => {
    for (const [name, fn] of functions) {
      const minutes = Number(/rate\((\d+) minutes\)/.exec(WORKERS[name] ?? '')?.[1] ?? 0);
      for (const [what, metric, statistic, threshold] of [
        ['failed', 'Errors', 'Sum', 1], ['timeout', 'Duration', 'Maximum', fn.Timeout * 1000 - 1000],
      ] as const) {
        const alarm = alarms.get(`index-${name}-${what}`)!;
        assert.deepEqual([alarm.Namespace, alarm.MetricName, alarm.Statistic, alarm.Period, alarm.Threshold],
          ['AWS/Lambda', metric, statistic, 300, threshold]);
        assert.deepEqual(alarm.Dimensions, [{ Name: 'FunctionName', Value: { Ref: fn.id } }]);
        // One alarm while every run fails, not one for each run.
        assert.ok(alarm.EvaluationPeriods * alarm.Period > minutes * 60 && alarm.DatapointsToAlarm === 1, name);
      }
    }
  });

  test(`${stage}: what the runs count and nobody would see raises an alarm`, () => {
    const queries = Object.fromEntries([...alarms].filter(([name, a]) => a.Metrics && !name.endsWith('-not-through')).map(([name, a]) => {
      assert.deepEqual(a.Metrics.map((m: any) => m.ReturnData ?? true), [true]);
      return [name, a.Metrics[0].Expression];
    }));
    assert.deepEqual(queries, {
      'index-event-dead': `SELECT SUM("index_events_dead_total") FROM "GenFlowly" WHERE "source" = 'service'`,
      'index-event-dead-customer': `SELECT SUM("index_events_dead_total") FROM "GenFlowly" WHERE "source" = 'customer'`,
      'index-items-parked': 'SELECT SUM("rag_items_parked_total") FROM "GenFlowly"',
      'index-customer-on-hold': 'SELECT SUM("index_long_holds_total") FROM "GenFlowly"',
      'index-model-unknown': `SELECT SUM("rag_adapter_errors_total") FROM "GenFlowly" WHERE "code" = 'unknown_model'`,
      'index-batch-off': `SELECT SUM("rag_adapter_errors_total") FROM "GenFlowly" WHERE "operation" = 'batch_off'`,
      'index-settings-unreadable': `SELECT SUM("index_settings_unreadable_total") FROM "GenFlowly" WHERE "source" = 'service'`,
      'index-settings-broken': `SELECT SUM("index_settings_unreadable_total") FROM "GenFlowly" WHERE "source" = 'customer'`,
      'index-deletion-unattended': 'SELECT SUM("index_deletions_unattended_total") FROM "GenFlowly"',
      'index-vendor-jobs-left': 'SELECT SUM("index_vendor_jobs_left_total") FROM "GenFlowly"',
    });
    const rare: Record<string, number[]> = {
      'index-settings-unreadable': [1800, 4, 3, 1],
      // What goes on for weeks is one alarm, and one mail: a waiting item asks once an hour, the sweep twice.
      'index-settings-broken': [3600, 3, 1, 1], 'index-deletion-unattended': [3600, 3, 1, 1],
    };
    for (const name of Object.keys(queries)) {
      const { Metrics, EvaluationPeriods, DatapointsToAlarm, Threshold } = alarms.get(name)!;
      assert.deepEqual([Metrics[0].Period, EvaluationPeriods, DatapointsToAlarm, Threshold], rare[name] ?? [300, 1, 1, 1], name);
      // Metrics Insights looks no further back.
      assert.ok(Metrics[0].Period * EvaluationPeriods <= 3 * 3600, name);
    }
    // The worker that comes most seldom: each of the alarm's periods has a run of it.
    assert.equal(WORKERS.sweep, 'rate(30 minutes)');
    // The other side of these words.
    const library = join(__dirname, '../../encoding-library/src/encoding_library');
    const wrote = (path: string, text: string) => assert.ok(readFileSync(path, 'utf8').includes(text), `${path}: ${text}`);
    wrote(join(library, 'observability/metrics.py'), '_DEFAULT_NAMESPACE = "GenFlowly"');
    wrote(join(library, 'core/metrics.py'), 'ITEMS_PARKED = "rag_items_parked_total"');
    wrote(join(library, 'core/metrics.py'), 'ADAPTER_ERRORS = "rag_adapter_errors_total"');
    wrote(join(library, 'core/pipeline/batch.py'), '_count_error("batch_off", code)');
    wrote(join(library, 'core/pipeline/batch.py'), 'MODEL_UNKNOWN = "unknown_model"');
    wrote(join(SERVER, 'services/index_customers.py'), 'count("index_settings_unreadable_total", source="customer" if _is_broken(error) else "service"');
    wrote(join(SERVER, 'handlers/index_workers_lambda.py'), 'count("index_deletions_unattended_total", left)');
    wrote(join(SERVER, 'services/index_deletes.py'), 'count("index_vendor_jobs_left_total", no_key, code=KEY_MISSING)');
    wrote(join(SERVER, 'handlers/index_events_lambda.py'), 'count("index_events_dead_total", operation=operation, code=code_of(e), source=_whose(e))');
    wrote(join(SERVER, 'services/index_rag.py'), 'count("index_long_holds_total", code=hold.code)');
    wrote(join(SERVER, 'handlers/index_events_lambda.py'), 'return "customer" if own else "service"');
  });

  test(`${stage}: the dashboard charts every Lambda and both queues by their names`, () => {
    const dashboard = JSON.parse(readFileSync(join(__dirname, `../../observability/grafana/index-write-path-${stage}.json`), 'utf8'));
    const targets = dashboard.panels.flatMap((row: any) => row.panels.flatMap((panel: any) => panel.targets));
    const charted = (dimension: string) => new Set(targets.flatMap((target: any) => target.dimensions[dimension] ?? []));
    assert.deepEqual(charted('FunctionName'), new Set([...functions.values()].map((fn) => fn.FunctionName)));
    assert.deepEqual(charted('QueueName'), new Set([names.eventsQueue, names.eventsDeadLetterQueue]));
  });

  test(`${stage}: a worker of which no run gets through raises an alarm, also when none starts`, () => {
    const operations: Record<string, string> = { sweep: 'sweep', poll: 'poll', embed: 'embed_pending' };
    assert.deepEqual([...alarms.keys()].filter((name) => name.endsWith('-not-through')).sort(),
      Object.keys(WORKERS).map((name) => `index-${name}-not-through`).sort());
    for (const [name, operation] of Object.entries(operations)) {
      const alarm = alarms.get(`index-${name}-not-through`)!;
      assert.deepEqual([alarm.ComparisonOperator, alarm.Threshold, alarm.EvaluationPeriods, alarm.DatapointsToAlarm, alarm.TreatMissingData],
        ['LessThanThreshold', 1, 3, 3, 'breaching']);
      const [sum, ...counted] = [...alarm.Metrics].sort((a: any, b: any) => Number(!!b.Expression) - Number(!!a.Expression));
      assert.equal(sum.Expression, 'FILL(done, 0) + FILL(idle, 0)');
      assert.deepEqual(Object.fromEntries(counted.map((m: any) => [m.Id, [m.ReturnData, m.MetricStat.Stat, m.MetricStat.Period,
        m.MetricStat.Metric.Namespace, m.MetricStat.Metric.MetricName, m.MetricStat.Metric.Dimensions]])),
      Object.fromEntries([['done', 'done'], ['idle', 'not_configured']].map(([id, result]) => [id, [false, 'Sum', 3600, 'GenFlowly',
        'index_worker_runs_total', [{ Name: 'operation', Value: operation }, { Name: 'result', Value: result }, { Name: 'service', Value: 'encoding-server' }]]])));
    }
  });

  test(`${stage}: every alarm mails the topic's subscribers, and no data is good news, but of a worker`, () => {
    assert.equal(alarms.size, 2 * functions.size + 10 + Object.keys(WORKERS).length);
    for (const [name, alarm] of alarms) {
      assert.deepEqual(plain(alarm.AlarmActions), [`arn:aws:sns:${REGION}:${ACCOUNT}:encoding-service-${stage}-index-alerts`], name);
      if (!name.endsWith('-not-through')) {
        assert.deepEqual([alarm.TreatMissingData, alarm.ComparisonOperator], ['notBreaching', 'GreaterThanOrEqualToThreshold'], name);
      }
      assert.ok(alarm.AlarmDescription.length > 40, name);
    }
  });

  test(`${stage}: the runbook says of every alarm what to do`, () => {
    const runbook = [...readFileSync(join(SERVER, 'development.md'), 'utf8').matchAll(/^\| `(index-[^`]+)` \| .+ \| .+ \|$/gm)]
      .map(([, name]) => new RegExp(`^${name.replace('<lambda>', `(${[...functions.keys()].join('|')})`).replace('<worker>', `(${Object.keys(WORKERS).join('|')})`)}$`));
    const ofTheQueue = ['index-events-dlq-not-empty', 'index-events-too-old'];
    for (const name of [...alarms.keys(), ...ofTheQueue]) assert.ok(runbook.some((row) => row.test(name)), name);
    for (const row of runbook) assert.ok([...alarms.keys(), ...ofTheQueue].some((name) => row.test(name)), String(row));
  });

  test(`${stage}: every log expires after 90 days`, () => {
    const kept = new Map(ofType('Custom::LogRetention').map(([, r]) =>
      [plain(r.Properties.LogGroupName), r.Properties.RetentionInDays]));
    for (const [name, fn] of functions) assert.equal(kept.get(`/aws/lambda/<${fn.id}>`), 90, name);
    for (const [id, group] of ofType('AWS::Logs::LogGroup')) assert.equal(group.Properties.RetentionInDays, 90, id);
  });
}
