// What the index's write path keeps: its queue table as the library's adapter
// expects it, and an events queue only the proxy, the indexer and the sweeper can send to.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { IndexDataStack, indexNames } from '../lib/index-data-stack';

const ACCOUNT = '111111111111';
const env = { account: ACCOUNT, region: 'us-east-1' };

const synth = (stage: STAGES) => {
  const stack = new IndexDataStack(new cdk.App(), 'IndexData', { stage, env });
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

  test(`${stage}: the stack makes its queues and its table, and nothing that costs by the month or mails anybody`, () => {
    assert.deepEqual([...new Set(Object.values(resources).map((r) => r.Type))].sort(),
      ['AWS::DynamoDB::Table', 'AWS::SQS::Queue', 'AWS::SQS::QueuePolicy']);
    assert.deepEqual(Object.keys(Template.fromStack(stack).toJSON().Outputs), ['IndexEventsQueueUrl']);
    assert.equal(stack.dependencies.length, 0);
  });

  const denials = (queueId: string) =>
    ofType('AWS::SQS::QueuePolicy')
      .filter((p) => p.Properties.Queues.some((q: any) => q.Ref === queueId))
      .flatMap((p) => p.Properties.PolicyDocument.Statement);

  test(`${stage}: only the proxy, the indexer and the sweeper may send an event, and nobody writes to the dead letter queue`, () => {
    const partition = { Ref: 'AWS::Partition' };
    const arn = (rest: string) => ({ 'Fn::Join': ['', ['arn:', partition, `:iam::${ACCOUNT}:${rest}`]] });
    const send = (queueId: string) => denials(queueId).filter((s: any) => s.Sid === 'OnlyTheseMaySend');
    const [onEvents] = send(events.id);
    assert.equal(onEvents.Effect, 'Deny');
    assert.deepEqual(onEvents.Principal, { AWS: '*' });
    assert.equal(onEvents.Action, 'sqs:SendMessage');
    assert.deepEqual(onEvents.Condition, { ArnNotEquals: { 'aws:PrincipalArn': [
      arn(`user/gen-ai-proxy-service-${stage}-flyio-user`), arn(`role/${names.indexerRole}`), arn(`role/${names.sweepRole}`),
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
}
