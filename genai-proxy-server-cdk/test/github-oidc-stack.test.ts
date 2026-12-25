import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { flyioSecretNames } from '../lib/flyio-iam-stack';
import { DEPLOY_BRANCHES, deployRoleVariable, GitHubOidcStack, oidcSubject } from '../lib/github-oidc-stack';
import { buildStacks, flat, list, logicalIdOf, resourcesOfType, statements, STAGES_UNDER_TEST, toJson, walk } from './stacks';

const REPOSITORY = 'ExampleOrg/example-repo';
const ISSUER = 'token.actions.githubusercontent.com';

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

  // IAM StringEquals/StringLike on the subject, as AWS evaluates them for this trust.
  const admits = (condition: any, subject: string) => {
    const exact = condition.StringEquals?.[`${ISSUER}:sub`];
    const like = condition.StringLike?.[`${ISSUER}:sub`];
    if (condition.StringEquals?.[`${ISSUER}:aud`] !== 'sts.amazonaws.com') return false;
    if (exact !== undefined) return exact === subject;
    const escaped = String(like).split('*').map((part) => part.replace(/[.+?^$|()[\]{}\\]/g, '\\$&'));
    const pattern = new RegExp('^' + escaped.join('.*') + '$');
    return like !== undefined && pattern.test(subject);
  };
  const subject = (ref: string) => `repo:${REPOSITORY}:ref:${ref}`;

  test(`${stage}: the deploy role trusts only this repository's ${stage} deploy branches, for STS (UA-694)`, () => {
    const statementList = trust('GitHubDeployRole');
    assert.equal(statementList.length, 1);
    const [statement] = statementList;
    assert.equal(statement.Action, 'sts:AssumeRoleWithWebIdentity');
    assert.deepEqual(statement.Principal, { Federated: { Ref: providerId } });
    assert.equal(admits(statement.Condition, oidcSubject(REPOSITORY, DEPLOY_BRANCHES[stage].replace('*', 'main'))), true);
    assert.equal(admits(statement.Condition, subject('refs/pull/7/merge')), false, 'a pull request');
    assert.equal(admits(statement.Condition, subject('refs/tags/v1')), false, 'a tag');
    assert.equal(admits(statement.Condition, `repo:${REPOSITORY}:environment:${stage}`), false, 'an environment subject without the branch');
    assert.equal(admits(statement.Condition, `repo:someone/fork:ref:refs/heads/main`), false, 'another repository');
    assert.equal(admits(statement.Condition, `repo:${REPOSITORY}x:ref:refs/heads/main`), false, 'a repository named like this one');
    if (stage === 'production') {
      assert.equal(DEPLOY_BRANCHES[stage], 'main');
      assert.equal(admits(statement.Condition, subject('refs/heads/development')), false, 'another branch');
      assert.equal(admits(statement.Condition, subject('refs/heads/main-x')), false, 'a branch named like main');
    }
  });

  test(`${stage}: the deploy role's ARN output names the stage's repository variable`, () => {
    const output = Object.values<any>(template.Outputs ?? {}).find((o) => o.Value?.['Fn::GetAtt']?.[0] === roleId('GitHubDeployRole'));
    assert.ok(output);
    assert.match(output.Description, new RegExp(deployRoleVariable(stage)));
    assert.match(deployRoleVariable(stage), /^AWS_DEPLOY_ROLE_ARN_[A-Z0-9_]+$/);
  });

  test(`${stage}: the security-audit role trusts only main and is read-only (UA-694)`, () => {
    const [statement] = trust('GitHubSecurityAuditRole');
    assert.deepEqual(statement.Condition.StringEquals, {
      [`${ISSUER}:aud`]: 'sts.amazonaws.com',
      [`${ISSUER}:sub`]: subject('refs/heads/main'),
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
    const tableCheck = ['dynamodb:DescribeContinuousBackups', 'dynamodb:DescribeTable'];
    assert.deepEqual(actions.filter((a) => a.startsWith('dynamodb:')).sort(), tableCheck, 'only the table hardening check reads DynamoDB (UA-692)');
    for (const forbidden of [/^iam:/, /^ec2:/, /^ecs:/, /^kms:/, /^dynamodb:/, /^lambda:/, /:\*$/, /^\*$/]) {
      assert.deepEqual(actions.filter((a) => forbidden.test(a) && !tableCheck.includes(a)), [], `no ${forbidden}`);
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
