import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DynamoDBStack } from '../lib/dynamodb-stack';

const app = new cdk.App();
const stack = new DynamoDBStack(app, 'Dynamo', {});
const template = Template.fromStack(stack).toJSON();

const tables = Object.values<any>(template.Resources).filter((r) => r.Type === 'AWS::DynamoDB::Table');
const table = (name: string) => tables.find((t) => t.Properties.TableName === name);
const granted = new Set(
  // A created table's literal name sits on its CfnTable; the by-name grant slot has no CfnTable and names itself.
  stack.dynamoDbTableList.map((t) => (t.node.defaultChild as cdk.aws_dynamodb.CfnTable | undefined)?.tableName ?? t.tableName)
);

test('the device registry is keyed by account and Mac, with no index, and the proxy may use it (UA-633)', () => {
  const devices = table('CustomerDevices');
  assert.ok(devices, 'no CustomerDevices table');
  assert.deepEqual(devices.Properties.KeySchema, [
    { AttributeName: 'customerId', KeyType: 'HASH' },
    { AttributeName: 'deviceId', KeyType: 'RANGE' },
  ]);
  assert.equal(devices.Properties.GlobalSecondaryIndexes, undefined);
  assert.ok(granted.has('CustomerDevices'));
});

test('every table the stack defines is in the list the proxy is granted', () => {
  const names = tables.map((t) => t.Properties.TableName).sort();
  assert.deepEqual(names.filter((name) => !granted.has(name)), []);
});

test('content reports expire on their expiresAt, which the proxy sets from CONTENT_REPORT_RETENTION_DAYS (UA-703)', () => {
  const reports = table('ContentReports');
  assert.ok(reports, 'no ContentReports table');
  assert.deepEqual(reports.Properties.TimeToLiveSpecification, { AttributeName: 'expiresAt', Enabled: true });
});

test('finished deletion jobs expire on their expiresAt (UA-927)', () => {
  const jobs = table('PurgeJobs');
  assert.ok(jobs, 'no PurgeJobs table');
  assert.deepEqual(jobs.Properties.TimeToLiveSpecification, { AttributeName: 'expiresAt', Enabled: true });
});

// What a chat's order, turns and usage need. The index is read whole for every opened page, so an attribute that
// holds content (text, attachments, tool data, prompts, facts, errors, activity) or grows with it stays out.
const MESSAGE_INDEX_ATTRIBUTES = [
  'aiConfig',
  'costUsd',
  'createdAt',
  'customerId',
  'inputTokens',
  'instructionId',
  'instructionVersion',
  'outputTokens',
  'previousMessageId',
  'reasoningCostUsd',
  'reasoningTokens',
  'role',
  'tokensReadFromCache',
  'totalTokens',
  'usageByModelJson',
];

test("a chat's messages are listed in order by an index that carries none of their content (UA-816)", () => {
  const messages = table('Message');
  const index = messages.Properties.GlobalSecondaryIndexes.find((i: any) => i.IndexName === 'conversationSequenceIndex');
  assert.ok(index, 'no conversationSequenceIndex');
  assert.deepEqual(index.KeySchema, [
    { AttributeName: 'conversationId', KeyType: 'HASH' },
    { AttributeName: 'sequence', KeyType: 'RANGE' },
  ]);
  const typeOf = (name: string) => messages.Properties.AttributeDefinitions.find((a: any) => a.AttributeName === name)?.AttributeType;
  assert.equal(typeOf('conversationId'), 'S');
  assert.equal(typeOf('sequence'), 'N');
  assert.equal(index.Projection.ProjectionType, 'INCLUDE');
  assert.deepEqual([...index.Projection.NonKeyAttributes].sort(), MESSAGE_INDEX_ATTRIBUTES);
});
