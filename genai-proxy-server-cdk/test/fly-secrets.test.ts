import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { STAGES } from '@genflowly/cdk-commons';
import { flySecretNames } from '../lib/fly-secrets';
import { deployRoleName } from '../lib/github-oidc-stack';
import { buildStacks, flat, list, resourcesOfType, statements, STAGES_UNDER_TEST, toJson, walk } from './stacks';

const REPO = path.join(__dirname, '..', '..');

for (const stage of STAGES_UNDER_TEST) {
  const { iam } = buildStacks(stage);
  const template = toJson(iam);
  const names = flySecretNames(stage);
  const parameters = Object.values(names).map((n) => `arn:<Partition>:ssm:<Region>:<AccountId>:parameter/${n}`);
  const made = [...resourcesOfType(template, 'Custom::FlyAccessKey'), ...resourcesOfType(template, 'Custom::FlySharedKey')];

  test(`${stage}: the three credentials are made for Parameter Store with the stage's own KMS key, and Secrets Manager holds none`, () => {
    assert.deepEqual(resourcesOfType(template, 'AWS::SecretsManager::Secret'), []);
    assert.deepEqual(made.map(([, r]) => r.Properties.ParameterName).sort(), Object.values(names).sort());
    for (const [, r] of made) assert.ok(r.Properties.KeyId['Fn::ImportValue']);
    assert.ok(Object.values(names).every((n) => n.includes(`-${stage}-`)));
  });

  test(`${stage}: the template carries no value: no resource, property or output takes a secret (UA-678)`, () => {
    const secret = [...walk(template)].filter((v) => v?.['Fn::GetAtt']?.[1] === 'SecretAccessKey' || (typeof v === 'string' && /\{\{resolve:/.test(v)));
    assert.deepEqual(secret, []);
    const allowed = ['Generation', 'KeyId', 'ParameterName', 'ServiceTimeout', 'ServiceToken', 'UserName'];
    for (const [, r] of made) assert.deepEqual(Object.keys(r.Properties).filter((k) => !allowed.includes(k)), []);
  });

  test(`${stage}: AWS never calls the Lambda again by itself, which would make a second key`, () => {
    assert.deepEqual(resourcesOfType(template, 'AWS::Lambda::EventInvokeConfig').map(([, c]) => c.Properties.MaximumRetryAttempts), [0]);
    for (const [, r] of made) assert.equal(r.Properties.ServiceTimeout, '600');
  });

  const roleId = (prefix: string) => resourcesOfType(template, 'AWS::IAM::Role').map(([id]) => id).find((id) => id.startsWith(prefix))!;
  const grants = (holds: (role: any) => boolean) =>
    statements(template).filter((s) => s.roles.some(holds)).map((s) => flat(s.statement));
  const summary = (found: any[], prefix: string) =>
    found.filter((s) => list<string>(s.Action).some((a) => a.startsWith(prefix)));

  test(`${stage}: only the deploy role reads the credentials, and opens the KMS key for them alone`, () => {
    const readers = statements(template).filter((s) => list<string>(s.statement.Action).some((a) => a.startsWith('ssm:Get')));
    assert.deepEqual(new Set(readers.flatMap((s) => [...s.roles, ...s.users])), new Set([deployRoleName(stage)]));
    const deploy = grants((role) => role === deployRoleName(stage));
    assert.deepEqual(deploy.map((s) => s.Action), ['ssm:GetParameter', 'ssm:GetParameterHistory', 'kms:Decrypt']);
    assert.deepEqual(deploy[0].Resource, parameters);
    assert.ok(deploy[1].Resource.endsWith(names.engineServiceKey));
    assert.deepEqual(deploy[2].Condition, { StringEquals: { 'kms:EncryptionContext:PARAMETER_ARN': parameters } });
  });

  test(`${stage}: the Lambda makes keys of the two Fly users only, and writes but never reads the credentials`, () => {
    const id = roleId('FlySecretsRole');
    const maker = grants((role) => role?.Ref === id);
    const users = resourcesOfType(template, 'AWS::IAM::User').map(([user]) => user).sort();
    const [keys] = summary(maker, 'iam:');
    assert.deepEqual(keys.Action, ['iam:CreateAccessKey', 'iam:DeleteAccessKey']);
    assert.deepEqual(list<any>(keys.Resource).map((r) => r['Fn::GetAtt'][0]).sort(), users);
    const [store] = summary(maker, 'ssm:');
    assert.deepEqual([store.Action, store.Resource], [['ssm:PutParameter', 'ssm:DeleteParameter'], parameters]);
    const [encrypt] = summary(maker, 'kms:');
    assert.equal(encrypt.Action, 'kms:Encrypt');
    assert.deepEqual(encrypt.Condition, { StringEquals: { 'kms:EncryptionContext:PARAMETER_ARN': parameters } });
    assert.equal(maker.length, 4);
    assert.deepEqual(resourcesOfType(template, 'AWS::Lambda::Permission'), []);
  });
}

for (const [file, stage] of [['dev-proxy-server.yml', STAGES.BETA], ['prod-proxy-server.yml', STAGES.PROD]] as const) {
  test(`${file} reads the parameters the stack makes`, () => {
    const text = fs.readFileSync(path.join(REPO, '.github', 'workflows', file), 'utf8');
    assert.match(text, new RegExp(`^  STAGE: ${stage}$`, 'm'));
    assert.ok(text.includes(`printf 'gen-ai-proxy-service-%s-%s' "$STAGE" "$1"`));
    const read = [...text.matchAll(/\$\(secret ([a-z-]+)\)/g)].map((m) => `gen-ai-proxy-service-${stage}-${m[1]}`);
    assert.deepEqual(read.sort(), Object.values(flySecretNames(stage)).sort());
  });
}

test("the Lambda's own tests pass", () => {
  const run = spawnSync('python3', ['-m', 'unittest', 'discover', '-s', 'tests', '-t', '.'], {
    cwd: path.join(__dirname, '..', 'lambda', 'fly_secrets'),
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /Ran [1-9]\d* tests/);
});

test('both deploys try the two AWS keys before either app gets one', () => {
  for (const name of ['dev', 'prod']) {
    const text = fs.readFileSync(path.join(REPO, '.github', 'workflows', `${name}-proxy-server.yml`), 'utf8');
    const tried = text.lastIndexOf('works "the retrieval AWS key"');
    assert.ok(text.indexOf('works "the proxy AWS key"') > 0 && tried > 0, name);
    assert.ok(tried < text.indexOf('| fly', tried) && !/\| fly(ctl secrets|_import)/.test(text.slice(0, tried)), name);
  }
});
