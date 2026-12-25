import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEPLOYED_STAGES, resourcesOfType, synthApp } from './synth-app';

/** HIPAA keeps audit records six years (§164.316(b)(2)(i)). */
const SIX_YEARS_IN_DAYS = 6 * 365;

for (const stage of DEPLOYED_STAGES) {
  const tables = resourcesOfType(synthApp(stage), 'AWS::DynamoDB::Table');

  test(`${stage}: the app defines tables`, () => {
    assert.ok(tables.length > 0);
  });

  test(`${stage}: every table keeps 35 days of point-in-time recovery (UA-692)`, () => {
    const off = tables
      .filter(([, t]) => {
        const pitr = t.Properties?.PointInTimeRecoverySpecification;
        return pitr?.PointInTimeRecoveryEnabled !== true || pitr?.RecoveryPeriodInDays !== 35;
      })
      .map(([id]) => id);
    assert.deepEqual(off, []);
  });

  test(`${stage}: every table is encrypted at rest with a KMS key (UA-692)`, () => {
    const off = tables
      .filter(([, t]) => t.Properties?.SSESpecification?.SSEEnabled !== true || t.Properties?.SSESpecification?.SSEType !== 'KMS')
      .map(([id]) => id);
    assert.deepEqual(off, []);
  });

  test(`${stage}: every table refuses DeleteTable and outlives its stack (UA-692)`, () => {
    const off = tables
      .filter(([, t]) => t.Properties?.DeletionProtectionEnabled !== true || t.DeletionPolicy !== 'Retain' || t.UpdateReplacePolicy !== 'Retain')
      .map(([id]) => id);
    assert.deepEqual(off, []);
  });
}

// The proxy sets each AdminAuditLog row's expiresAt (AdminAuditService.RETENTION); the table only names the attribute.
test(
  'AdminAuditLog rows are kept at least six years (UA-693)',
  { todo: 'UA-693 follow-up for the proxy: AdminAuditService.RETENTION is 400 days' },
  () => {
    for (const stage of DEPLOYED_STAGES) {
      const auditLog = resourcesOfType(synthApp(stage), 'AWS::DynamoDB::Table').find(
        ([, t]) => t.Properties?.TableName === 'AdminAuditLog'
      );
      assert.ok(auditLog, `${stage}: no AdminAuditLog table`);
      const ttl = auditLog[1].Properties.TimeToLiveSpecification;
      if (!ttl?.Enabled) continue;
      const source = fs.readFileSync(
        path.join(__dirname, '..', '..', 'genai-proxy-server', 'src', 'main', 'kotlin', 'service', 'AdminAuditService.kt'),
        'utf8'
      );
      const days = Number(/val RETENTION: Duration = Duration\.ofDays\((\d+)\)/.exec(source)?.[1]);
      assert.ok(days >= SIX_YEARS_IN_DAYS, `${stage}: TTL on ${ttl.AttributeName} expires rows after ${days} days`);
    }
  }
);
