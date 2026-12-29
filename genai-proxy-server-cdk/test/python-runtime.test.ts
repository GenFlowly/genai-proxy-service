import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { PYTHON_LAMBDA_RUNTIME } from '../lib/constants';
import { SupportStack } from '../lib/support-stack';

// The repository's one Python version (major.minor).
const REPO_PYTHON = fs
  .readFileSync(path.join(__dirname, '..', '..', '.python-version'), 'utf8')
  .trim();

test("the Python Lambda runtime is the repository's .python-version", () => {
  assert.match(REPO_PYTHON, /^3\.\d+$/);
  assert.equal(PYTHON_LAMBDA_RUNTIME.name, `python${REPO_PYTHON}`);
});

test('every Python Lambda the support stack deploys runs that runtime', () => {
  const stack = new SupportStack(new cdk.App(), 'Support', {
    stage: STAGES.BETA,
    auth0Domain: 'auth.example.com',
    auth0Audience: 'https://api.example.com',
    supportEmails: 'support@example.com',
  });
  const functions = Object.values(
    Template.fromStack(stack).findResources('AWS::Lambda::Function')
  ) as { Properties: { Runtime?: string } }[];
  const python = functions.filter((fn) =>
    (fn.Properties.Runtime ?? '').startsWith('python')
  );
  assert.ok(python.length >= 1, 'the support Lambda is a Python function');
  for (const fn of python) {
    assert.equal(fn.Properties.Runtime, PYTHON_LAMBDA_RUNTIME.name);
  }
});
