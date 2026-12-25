import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { flyioSecretNames } from '../lib/flyio-iam-stack';
import { GitHubOidcStack, SECURITY_SCAN_ENVIRONMENT } from '../lib/github-oidc-stack';
import { buildStacks, list, logicalIdOf, resourcesOfType, statements, STAGES_UNDER_TEST, toJson, walk } from './stacks';

const REPOSITORY = 'ExampleOrg/example-repo';
const ISSUER = 'token.actions.githubusercontent.com';

// CloudFormation joins with the pseudo parameters; tests read the ARNs as literal strings.
const flat = (value: any): any => {
  if (Array.isArray(value)) return value.map(flat);
  if (value && typeof value === 'object') {
    if (value['Fn::Join']) return value['Fn::Join'][1].map(flat).join(value['Fn::Join'][0]);
    if (value.Ref?.startsWith('AWS::')) return `<${value.Ref.slice(5)}>`;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, flat(v)]));
  }
  return value;
};

for (const stage of STAGES_UNDER_TEST) {
  const app = new cdk.App();
  const stack = new GitHubOidcStack(app, 'GitHubOidc', { stage, repository: REPOSITORY });
  const template = flat(toJson(stack));
  const roleId = (prefix: string) => logicalIdOf(template, 'AWS::IAM::Role', prefix);
  const trust = (prefix: string) => list<any>(template.Resources[roleId(prefix)].Properties.AssumeRolePolicyDocument.Statement);
  const providerId = logicalIdOf(template, 'AWS::IAM::OIDCProvider', 'GitHubOidcProvider');
  const deployStatements = statements(template).filter((s) => s.roles.some((r) => r?.Ref === roleId('GitHubDeployRole')));
  const allowed = (action: string) =>
    deployStatements
      .filter((s) => s.statement.Effect === 'Allow' && list<string>(s.statement.Action).includes(action))
      .flatMap((s) => list<string>(s.statement.Resource));

  test(`${stage}: the deploy role trusts only this repository's ${stage} environment, for STS (UA-694)`, () => {
    assert.deepEqual(trust('GitHubDeployRole'), [
      {
        Action: 'sts:AssumeRoleWithWebIdentity',
        Effect: 'Allow',
        Principal: { Federated: { Ref: providerId } },
        Condition: {
          StringEquals: {
            [`${ISSUER}:aud`]: 'sts.amazonaws.com',
            [`${ISSUER}:sub`]: `repo:${REPOSITORY}:environment:${stage}`,
          },
        },
      },
    ]);
  });

  test(`${stage}: the security-audit role trusts only the ${SECURITY_SCAN_ENVIRONMENT} environment and is read-only (UA-694)`, () => {
    const [statement] = trust('GitHubSecurityAuditRole');
    assert.deepEqual(statement.Condition.StringEquals, {
      [`${ISSUER}:aud`]: 'sts.amazonaws.com',
      [`${ISSUER}:sub`]: `repo:${REPOSITORY}:environment:${SECURITY_SCAN_ENVIRONMENT}`,
    });
    const role = template.Resources[roleId('GitHubSecurityAuditRole')].Properties;
    assert.deepEqual(role.ManagedPolicyArns.sort(), [
      'arn:<Partition>:iam::aws:policy/SecurityAudit',
      'arn:<Partition>:iam::aws:policy/job-function/ViewOnlyAccess',
    ]);
    assert.equal(role.Policies, undefined);
    assert.ok(statements(template).every((s) => !s.roles.some((r) => r?.Ref === roleId('GitHubSecurityAuditRole'))));
  });

  test(`${stage}: the GitHub OIDC provider issues for STS only`, () => {
    const provider = template.Resources[providerId].Properties;
    assert.equal(provider.Url, `https://${ISSUER}`);
    assert.deepEqual(provider.ClientIdList, ['sts.amazonaws.com']);
  });

  test(`${stage}: the deploy role may assume only the CDK bootstrap roles, and nothing allows '*' but the ECR login (UA-694)`, () => {
    assert.deepEqual(allowed('sts:AssumeRole'), ['arn:<Partition>:iam::<AccountId>:role/cdk-hnb659fds-*']);
    const wildcard = deployStatements.filter((s) => list(s.statement.Resource).includes('*'));
    assert.deepEqual(wildcard.map((s) => list(s.statement.Action)), [['ecr:GetAuthorizationToken']]);
    const actions = deployStatements.flatMap((s) => list<string>(s.statement.Action));
    for (const forbidden of [/^iam:/, /^ec2:/, /^ecs:/, /^kms:/, /^dynamodb:/, /^lambda:/, /:\*$/, /^\*$/]) {
      assert.deepEqual(actions.filter((a) => forbidden.test(a)), [], `no ${forbidden}`);
    }
    assert.ok(deployStatements.every((s) => s.statement.Effect === 'Allow'));
  });

  test(`${stage}: the deploy role reads exactly the stage's Fly secrets, by name (UA-678, UA-694)`, () => {
    const names = Object.values(flyioSecretNames(stage));
    assert.deepEqual(
      allowed('secretsmanager:GetSecretValue').sort(),
      names.map((n) => `arn:<Partition>:secretsmanager:<Region>:<AccountId>:secret:${n}-??????`).sort()
    );
    assert.ok(names.every((n) => n.includes(`-${stage}-`)));
  });

  test(`${stage}: the deploy role writes the Mac release bucket the S3 stack makes, and pushes only the stage's encoding images`, () => {
    const s3Template = toJson(buildStacks(stage).s3);
    const bucketName = resourcesOfType(s3Template, 'AWS::S3::Bucket')
      .map(([, b]) => b.Properties.BucketName)
      .find((n: string) => n.endsWith('-desktop-releases'));
    assert.ok(bucketName);
    assert.deepEqual(allowed('s3:PutObject'), [`arn:<Partition>:s3:::${bucketName}/*`]);
    assert.deepEqual(allowed('s3:ListBucket'), [`arn:<Partition>:s3:::${bucketName}`]);
    assert.deepEqual(allowed('s3:DeleteObject'), []);
    assert.deepEqual(allowed('ecr:PutImage'), [`arn:<Partition>:ecr:<Region>:<AccountId>:repository/encoding-service-${stage}-*`]);
  });

  test(`${stage}: the stack outputs only role and provider ARNs`, () => {
    assert.deepEqual(Object.keys(template.Outputs).sort(), ['GitHubDeployRoleArn', 'GitHubOidcProviderArn', 'GitHubSecurityAuditRoleArn']);
    for (const output of Object.values<any>(template.Outputs)) {
      assert.ok([...walk(output.Value)].every((v) => !v?.['Fn::GetAtt'] || v['Fn::GetAtt'][1] === 'Arn'));
    }
  });
}

test('an existing GitHub OIDC provider is used instead of creating one', () => {
  const existing = 'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com';
  const app = new cdk.App();
  const stack = new GitHubOidcStack(app, 'GitHubOidc', { stage: STAGES_UNDER_TEST[0], repository: REPOSITORY, oidcProviderArn: existing });
  const template = toJson(stack);
  assert.deepEqual(resourcesOfType(template, 'AWS::IAM::OIDCProvider'), []);
  const roles = resourcesOfType(template, 'AWS::IAM::Role');
  assert.equal(roles.length, 2);
  for (const [, role] of roles) {
    assert.equal(role.Properties.AssumeRolePolicyDocument.Statement[0].Principal.Federated, existing);
  }
});
