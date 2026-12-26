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
