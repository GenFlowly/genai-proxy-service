// What the index's write path keeps: its queue table as the library's adapter
// expects it, and an events queue only two identities can send to.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { IndexDataStack, indexNames } from '../lib/index-data-stack';

const ACCOUNT = '111111111111';
const env = { account: ACCOUNT, region: 'us-east-1' };
const OPERATOR = `arn:aws:iam::${ACCOUNT}:role/operator`;

const synth = (stage: STAGES, operatorPrincipalArn?: string) => {
  const stack = new IndexDataStack(new cdk.App(), 'IndexData', { stage, env, operatorPrincipalArn });
  const resources = Template.fromStack(stack).toJSON().Resources as Record<string, any>;
  const ofType = (type: string) => Object.values(resources).filter((r) => r.Type === type);
  return { stack, resources, ofType };
};

for (const stage of [STAGES.BETA, STAGES.PROD]) {
  const names = indexNames(stage);
  const { stack, resources, ofType } = synth(stage);
  const queueNamed = (name: string) => {
    const found = Object.entries(resources).find(([, r]) => r.Type === 'AWS::SQS::Queue' && r.Properties.QueueName === name);
    assert.ok(found, name);
    return { id: found[0], properties: found[1].Properties };
  };
  const events = queueNamed(names.eventsQueue);
  const dlq = queueNamed(names.eventsDeadLetterQueue);

  test(`${stage}: the queue table has the keys and indexes the library's adapter names`, () => {
    const [table, ...others] = ofType('AWS::DynamoDB::Table').map((t) => t.Properties);
    assert.equal(others.length, 0);
    assert.equal(table.TableName, names.embeddingQueueTable);
    const keys = (schema: any[]) => schema.map((k) => `${k.AttributeName} ${k.KeyType}`);
    assert.deepEqual(keys(table.KeySchema), ['pk HASH', 'sk RANGE']);
    assert.ok(table.AttributeDefinitions.every((a: any) => a.AttributeType === 'S'));
    const [queueIndex] = table.GlobalSecondaryIndexes;
    assert.deepEqual([queueIndex.IndexName, keys(queueIndex.KeySchema), queueIndex.Projection.ProjectionType],
      ['queue-index', ['queue HASH', 'turn RANGE'], 'ALL']);
    const [jobIndex] = table.LocalSecondaryIndexes;
    assert.deepEqual([jobIndex.IndexName, keys(jobIndex.KeySchema), jobIndex.Projection.ProjectionType],
      ['job-index', ['pk HASH', 'jobId RANGE'], 'ALL']);

    const adapter = readFileSync(join(__dirname, '../../encoding-library/src/encoding_library/adapters/dynamo_pending.py'), 'utf8');
    assert.match(adapter, /queue-index {2}GSI {2}HASH `queue` \(S\), RANGE `turn` \(S\)/);
    assert.match(adapter, /job-index {4}LSI {2}HASH `pk` \(S\), {4}RANGE `jobId` \(S\)/);
  });

  test(`${stage}: the queue table is encrypted, recoverable and kept, and no waiting item expires`, () => {
    const [table] = ofType('AWS::DynamoDB::Table');
    assert.deepEqual(table.Properties.SSESpecification, { SSEEnabled: true });
    assert.deepEqual(table.Properties.PointInTimeRecoverySpecification, { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: 35 });
    assert.equal(table.Properties.DeletionProtectionEnabled, true);
    assert.equal(table.DeletionPolicy, 'Retain');
    assert.equal(table.UpdateReplacePolicy, 'Retain');
    const { AttributeName: expiry } = table.Properties.TimeToLiveSpecification;
    assert.ok(readFileSync(join(__dirname, '../../encoding-server/services/index_progress.py'), 'utf8').includes(`"${expiry}"`));
    assert.ok(!readFileSync(join(__dirname, '../../encoding-library/src/encoding_library/adapters/dynamo_pending.py'), 'utf8').includes(expiry));
  });

  test(`${stage}: both queues are encrypted, and an event is tried five times`, () => {
    for (const queue of [events, dlq]) assert.equal(queue.properties.KmsMasterKeyId, 'alias/aws/sqs');
    assert.equal(events.properties.RedrivePolicy.maxReceiveCount, 5);
    const waits = /^RETRY_SECONDS = \((.*)\)$/m.exec(readFileSync(
      join(__dirname, '../../encoding-server/handlers/index_events_lambda.py'), 'utf8'))![1].split(',');
    assert.equal(events.properties.RedrivePolicy.maxReceiveCount, waits.length + 1, 'the indexer counts the last try');
    assert.deepEqual(events.properties.RedrivePolicy.deadLetterTargetArn, { 'Fn::GetAtt': [dlq.id, 'Arn'] });
    assert.equal(events.properties.VisibilityTimeout, 300);
    assert.equal(dlq.properties.MessageRetentionPeriod, 14 * 24 * 3600);
  });

  test(`${stage}: the Postgres secrets are made without a value, and no template or output holds one`, () => {
    const secrets = ofType('AWS::SecretsManager::Secret');
    assert.deepEqual(secrets.map((s) => s.Properties.Name).sort(), [names.postgresOwnerSecret, names.postgresWriterSecret]);
    for (const secret of secrets) {
      assert.deepEqual(Object.keys(secret.Properties).sort(), ['Description', 'Name']);
      assert.equal(secret.DeletionPolicy, 'RetainExceptOnCreate');
    }
    const outputs = Template.fromStack(stack).toJSON().Outputs;
    assert.deepEqual(Object.keys(outputs), ['IndexEventsQueueUrl']);
  });

  const denials = (queueId: string) =>
    ofType('AWS::SQS::QueuePolicy')
      .filter((p) => p.Properties.Queues.some((q: any) => q.Ref === queueId))
      .flatMap((p) => p.Properties.PolicyDocument.Statement);

  test(`${stage}: only the proxy and the indexer may send an event, and nobody writes to the dead letter queue`, () => {
    const partition = { Ref: 'AWS::Partition' };
    const arn = (rest: string) => ({ 'Fn::Join': ['', ['arn:', partition, `:iam::${ACCOUNT}:${rest}`]] });
    const send = (queueId: string) => denials(queueId).filter((s: any) => s.Sid === 'OnlyTheseMaySend');
    const [onEvents] = send(events.id);
    assert.equal(onEvents.Effect, 'Deny');
    assert.deepEqual(onEvents.Principal, { AWS: '*' });
    assert.equal(onEvents.Action, 'sqs:SendMessage');
    assert.deepEqual(onEvents.Condition, { ArnNotEquals: { 'aws:PrincipalArn': [
      arn(`user/gen-ai-proxy-service-${stage}-flyio-user`), arn(`role/${names.indexerRole}`), arn(`role/${names.embedRole}`),
    ] } });
    const [onDlq] = send(dlq.id);
    assert.equal(onDlq.Effect, 'Deny');
    assert.equal(onDlq.Condition, undefined);
    // Nothing here opens a queue: what an identity may do comes from its own policy.
    for (const id of [events.id, dlq.id]) assert.ok(denials(id).every((s: any) => s.Effect === 'Deny'));
    for (const id of [events.id, dlq.id]) {
      assert.ok(denials(id).some((s: any) => s.Condition?.Bool?.['aws:SecureTransport'] === 'false'), 'TLS only');
    }
  });

  test(`${stage}: a failed event and an old one page the pipeline's topic`, () => {
    const alarms = ofType('AWS::CloudWatch::Alarm').map((a) => a.Properties);
    assert.equal(alarms.length, 2);
    const dead = alarms.find((a) => a.MetricName);
    assert.deepEqual([dead?.MetricName, dead?.Threshold, dead?.ComparisonOperator],
      ['ApproximateNumberOfMessagesVisible', 1, 'GreaterThanOrEqualToThreshold']);
    // A deletion's second pass, held back for 15 minutes, is no reason for an alarm.
    const old = alarms.find((a) => a.Metrics);
    assert.deepEqual([old?.Threshold, old?.ComparisonOperator], [600, 'GreaterThanThreshold']);
    const metrics = Object.fromEntries(old?.Metrics.map((m: any) =>
      [m.Id, m.Expression ?? [m.MetricStat.Metric.MetricName, m.MetricStat.Stat, m.MetricStat.Period]]));
    assert.deepEqual(metrics, {
      expr_1: 'IF(ready > 0, age, 0)',
      ready: ['ApproximateNumberOfMessagesVisible', 'Minimum', 300],
      age: ['ApproximateAgeOfOldestMessage', 'Maximum', 300],
    });
    for (const alarm of alarms) {
      assert.match(JSON.stringify(alarm.AlarmActions), new RegExp(`:sns:us-east-1:${ACCOUNT}:encoding-service-${stage}-pipeline-alerts"`));
    }
    const pipeline = readFileSync(join(__dirname, '../lib/stepfunctions-v2-stack.ts'), 'utf8');
    assert.match(pipeline, /topicName: `\$\{RESOURCE_NAMES\.ENCODING_SERVICE\}-\$\{props\.stage\}-pipeline-alerts`/);
    assert.equal(stack.dependencies.length, 0);
  });
}

test('a deploy that names no operator says so', () => {
  const warnings = (operator?: string) =>
    Annotations.fromStack(synth(STAGES.PROD, operator).stack).findWarning('*', Match.stringLikeRegexp('INDEX_EVENTS_OPERATOR_ARN'));
  assert.equal(warnings().length, 1);
  assert.equal(warnings(OPERATOR).length, 0);
});

test('the operator who redrives the dead letter queue is one more sender, when named', () => {
  const { ofType } = synth(STAGES.PROD, OPERATOR);
  const senders = ofType('AWS::SQS::QueuePolicy')
    .flatMap((p) => p.Properties.PolicyDocument.Statement)
    .flatMap((s: any) => s.Condition?.ArnNotEquals?.['aws:PrincipalArn'] ?? []);
  assert.equal(senders.length, 4);
  assert.equal(senders[3], OPERATOR);
});
