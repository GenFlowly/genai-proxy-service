// UA-714: every Lambda image is scanned when pushed, and the last images
// stay as rollback targets.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { EcrStack } from '../lib/ecr-stack';

for (const stage of [STAGES.BETA, STAGES.PROD]) {
  const app = new cdk.App();
  const resources = Template.fromStack(new EcrStack(app, 'Ecr', { stage })).toJSON().Resources as Record<string, any>;
  const repositories = Object.values(resources).filter((r) => r.Type === 'AWS::ECR::Repository');

  test(`${stage}: every repository scans each image on push`, () => {
    assert.deepEqual(repositories.map((r) => r.Properties.RepositoryName), [`encoding-service-${stage}-index-repo`]);
    for (const repo of repositories) {
      assert.deepEqual(repo.Properties.ImageScanningConfiguration, { ScanOnPush: true }, repo.Properties.RepositoryName);
    }
  });

  test(`${stage}: every repository keeps at least its last three images`, () => {
    for (const repo of repositories) {
      const rules = JSON.parse(repo.Properties.LifecyclePolicy.LifecyclePolicyText).rules;
      for (const rule of rules) {
        assert.equal(rule.selection.countType, 'imageCountMoreThan', repo.Properties.RepositoryName);
        assert.ok(rule.selection.countNumber >= 3, `${repo.Properties.RepositoryName}: ${rule.selection.countNumber}`);
      }
    }
  });
}
