import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { ADMIN_AUDIT_LOG_TABLE, FLY_ACCESS_KEY_GENERATIONS, flyioSecretNames } from '../lib/flyio-iam-stack';
import { buildStacks, flat, list, logicalIdOf, resourcesOfType, statements, STAGES_UNDER_TEST, toJson, walk } from './stacks';

for (const stage of STAGES_UNDER_TEST) {
  const { dynamo, kms: kmsStack, iam: iamStack, bootstrap } = buildStacks(stage);
  const template = toJson(iamStack);
  const kmsTemplate = toJson(kmsStack);
  const bootstrapTemplate = toJson(bootstrap);
  const dynamoTemplate = toJson(dynamo);

  // Each key is imported from the KMS stack; its export names the key's logical id.
  const keyOfExport = new Map<string, string>(
    Object.values<any>(kmsTemplate.Outputs ?? {})
      .filter((o) => o.Export && o.Value?.['Fn::GetAtt'])
      .map((o) => [o.Export.Name, o.Value['Fn::GetAtt'][0]])
  );
  const logicalId = (key: cdk.aws_kms.Key) => kmsStack.getLogicalId(key.node.defaultChild as cdk.CfnElement);
  const KEYS: Record<string, string> = {
    [logicalId(kmsStack.kmsKey)]: 'vendor-key',
    [logicalId(kmsStack.sealingKey)]: 'sealing-key',
  };
  const keyName = (resource: any): string => {
    const exported = resource?.['Fn::ImportValue'];
    return (exported && KEYS[keyOfExport.get(exported) ?? '']) ?? JSON.stringify(resource);
  };

  const userId = (prefix: string) => logicalIdOf(template, 'AWS::IAM::User', prefix);
  const statementsOf = (prefix: string) => {
    const id = userId(prefix);
    return statements(template).filter((s) => s.users.some((u) => u?.Ref === id));
  };

  // KMS actions the user's policies allow, by the key they name.
  function kmsActions(userPrefix: string): Record<string, string[]> {
    const byKey: Record<string, string[]> = {};
    statementsOf(userPrefix)
      .map((s) => s.statement)
      .filter((s: any) => s.Effect === 'Allow' && list<string>(s.Action).some((a) => a.startsWith('kms:')))
      .forEach((s: any) => {
        for (const resource of list(s.Resource)) {
          (byKey[keyName(resource)] ??= []).push(...list<string>(s.Action));
        }
      });
    Object.values(byKey).forEach((actions) => actions.sort());
    return byKey;
  }

  test(`${stage}: the proxy only encrypts with the vendor-key key and reads the sealing key's public half (UA-508, UA-510, UA-580)`, () => {
    assert.deepEqual(kmsActions('FlyioServiceUser'), {
      'vendor-key': ['kms:Encrypt'],
      'sealing-key': ['kms:GetPublicKey'],
    });
  });

  test(`${stage}: the proxy sends to the index-events queue and reads only a customer's deletion of the index's table (UA-766)`, () => {
    const grants = (prefix: string) =>
      statementsOf(prefix)
        .map((s) => flat(s.statement))
        .filter((s) => s.Effect === 'Allow' && /index-events|embedding-queue/.test(JSON.stringify(s.Resource)))
        .map(({ Action, Resource, Condition }) => ({ Action, Resource, Condition }));
    const arn = (service: string, name: string) => `arn:<Partition>:${service}:<Region>:<AccountId>:${name}`;
    assert.deepEqual(grants('FlyioServiceUser'), [
      { Action: 'sqs:SendMessage', Resource: arn('sqs', `encoding-service-${stage}-index-events`), Condition: undefined },
      {
        Action: 'dynamodb:GetItem',
        Resource: arn('dynamodb', `table/encoding-service-${stage}-embedding-queue`),
        Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['deletion#*'] } },
      },
    ]);
    assert.deepEqual(grants('RetrievalServerUser'), []);
    const sends = statementsOf('FlyioServiceUser').filter((s) => list<string>(s.statement.Action).some((a) => a.startsWith('sqs:') || a === '*'));
    assert.equal(sends.length, 1);
  });

  test(`${stage}: the retrieval server only decrypts, with the vendor-key key and the sealing key (UA-510, UA-580)`, () => {
    assert.deepEqual(kmsActions('RetrievalServerUser'), {
      'vendor-key': ['kms:Decrypt'],
      'sealing-key': ['kms:Decrypt'],
    });
  });

  // Why an output may not name a secret: CloudFormation keeps outputs for the stack's life,
  // `cdk deploy` prints them, and anyone with cloudformation:DescribeStacks reads them (UA-678).
  function secretBearingOutputs(stackTemplate: any): string[] {
    const secretIds = new Set(
      Object.entries<any>(stackTemplate.Resources)
        .filter(([, r]) => r.Type === 'AWS::SecretsManager::Secret')
        .map(([id]) => id)
    );
    return Object.entries<any>(stackTemplate.Outputs ?? {})
      .filter(([, output]) =>
        [...walk(output.Value)].some(
          (v) =>
            (typeof v === 'string' && /\{\{resolve:(secretsmanager|ssm-secure):/.test(v)) ||
            (v?.['Fn::GetAtt'] &&
              (v['Fn::GetAtt'][1] === 'SecretAccessKey' || secretIds.has(v['Fn::GetAtt'][0])))
        )
      )
      .map(([name]) => name);
  }

  test(`${stage}: no output of the IAM or bootstrap stack carries a secret (UA-678)`, () => {
    assert.deepEqual(secretBearingOutputs(template), []);
    assert.deepEqual(secretBearingOutputs(bootstrapTemplate), []);
    assert.ok(Object.keys(template.Outputs).every((name) => !/SecretAccessKey/.test(name)));
    assert.ok(Object.keys(bootstrapTemplate.Outputs ?? {}).every((name) => !/SECRET/.test(name)));
  });

  test(`${stage}: the bootstrap stack creates no IAM user or access key; GitHub Actions uses the OIDC roles (UA-694)`, () => {
    assert.deepEqual(resourcesOfType(bootstrapTemplate, 'AWS::IAM::User'), []);
    assert.deepEqual(resourcesOfType(bootstrapTemplate, 'AWS::IAM::AccessKey'), []);
    assert.deepEqual(resourcesOfType(bootstrapTemplate, 'AWS::SecretsManager::Secret'), []);
    assert.equal(resourcesOfType(bootstrapTemplate, 'AWS::IAM::RolePolicy').length, 1);
  });

  const secretOf = (name: string) => {
    const found = resourcesOfType(template, 'AWS::SecretsManager::Secret').filter(([, r]) => r.Properties.Name === name);
    assert.equal(found.length, 1, `one secret named ${name}`);
    return found[0];
  };
  // The access key whose SecretAccessKey the secret's value holds, and that key's user.
  const keyInSecret = (secret: any) => {
    const atts = [...walk(secret.Properties.SecretString)].filter((v) => v?.['Fn::GetAtt']?.[1] === 'SecretAccessKey');
    assert.equal(atts.length, 1);
    const keyId = atts[0]['Fn::GetAtt'][0];
    assert.equal(template.Resources[keyId].Type, 'AWS::IAM::AccessKey');
    return template.Resources[keyId].Properties.UserName.Ref;
  };

  test(`${stage}: each Fly app's key is kept in its own stage-named Secrets Manager secret (UA-678)`, () => {
    const names = flyioSecretNames(stage);
    assert.equal(keyInSecret(secretOf(names.proxyAwsAccessKey)[1]), userId('FlyioServiceUser'));
    assert.equal(keyInSecret(secretOf(names.retrievalAwsAccessKey)[1]), userId('RetrievalServerUser'));
    assert.ok(names.proxyAwsAccessKey.includes(`-${stage}-`));
  });

  test(`${stage}: no IAM user may read the Fly secrets; only the OIDC deploy role in GitHubOidcStack does (UA-678, UA-694)`, () => {
    const grants = statements(template).filter((s) =>
      list<string>(s.statement.Action).some((a) => a.startsWith('secretsmanager:'))
    );
    assert.deepEqual(grants, []);
    assert.equal(resourcesOfType(template, 'AWS::IAM::ManagedPolicy').filter(([id]) => id.startsWith('GitHubActions')).length, 0);
  });

  test(`${stage}: the engine service key is a generated 64-character secret with no punctuation, never in the template (UA-679)`, () => {
    const [, secret] = secretOf(flyioSecretNames(stage).engineServiceKey);
    assert.equal(secret.Properties.SecretString, undefined);
    assert.deepEqual(secret.Properties.GenerateSecretString, {
      ExcludePunctuation: true,
      IncludeSpace: false,
      PasswordLength: 64,
    });
    assert.ok(template.Outputs.EngineServiceKeySecretArn.Value.Ref);
  });

  test(`${stage}: neither Fly user may invoke a Lambda, and no Allow names every resource (UA-708)`, () => {
    const all = statements(template).map((s) => s.statement);
    assert.deepEqual(all.flatMap((s) => list<string>(s.Action)).filter((a) => a.startsWith('lambda:')), []);
    assert.deepEqual(all.filter((s) => s.Effect === 'Allow' && list(s.Resource).includes('*')), []);
  });

  // Where each user may list or delete attachment versions: an erasure takes a deleted file's
  // noncurrent versions too, under the customers/ prefix only (UA-704).
  const versionGrants = (prefix: string) =>
    statementsOf(prefix)
      .map((s) => flat(s.statement))
      .filter((s) => s.Effect === 'Allow')
      .flatMap((s) =>
        list<string>(s.Action)
          .filter((a) => a === 's3:ListBucketVersions' || a === 's3:DeleteObjectVersion')
          .flatMap((a) => list(s.Resource).map((r) => `${a} ${JSON.stringify(r)}`))
      );

  test(`${stage}: only the proxy deletes attachment versions, only under customers/, and lists them on the bucket (UA-704)`, () => {
    const proxy = versionGrants('FlyioServiceUser').filter((g) => !g.includes('customer-documents'));
    const deletes = proxy.filter((g) => g.startsWith('s3:DeleteObjectVersion'));
    const lists = proxy.filter((g) => g.startsWith('s3:ListBucketVersions'));
    assert.equal(deletes.length, 1, deletes.join('\n'));
    assert.ok(deletes[0].endsWith('/customers/*"'), deletes[0]);
    assert.equal(lists.length, 1, lists.join('\n'));
    assert.ok(!lists[0].includes('/*'), lists[0]);
    assert.deepEqual(versionGrants('RetrievalServerUser'), []);
  });

  // Write actions each user is explicitly denied on the admin audit log.
  const auditLogDenies = (prefix: string) =>
    statementsOf(prefix)
      .map((s) => flat(s.statement))
      .filter((s) => s.Effect === 'Deny')
      .filter((s) => list(s.Resource).includes(`arn:<Partition>:dynamodb:<Region>:<AccountId>:table/${ADMIN_AUDIT_LOG_TABLE}`))
      .flatMap((s) => list<string>(s.Action))
      .sort();

  test(`${stage}: the admin audit log is append-only for the proxy and read-only for the retrieval server (UA-708)`, () => {
    assert.ok(
      resourcesOfType(dynamoTemplate, 'AWS::DynamoDB::Table').some(([, t]) => t.Properties.TableName === ADMIN_AUDIT_LOG_TABLE)
    );
    const rewrites = ['dynamodb:BatchWriteItem', 'dynamodb:DeleteItem', 'dynamodb:PartiQLDelete', 'dynamodb:PartiQLUpdate', 'dynamodb:UpdateItem'];
    assert.deepEqual(auditLogDenies('FlyioServiceUser'), rewrites);
    assert.deepEqual(auditLogDenies('RetrievalServerUser'), [...rewrites, 'dynamodb:PartiQLInsert', 'dynamodb:PutItem'].sort());
  });

  test(`${stage}: the deleted SystemVendorApiKeys table gets no grant, and no table moves between the table policies (UA-724)`, () => {
    const policies = Object.keys(template.Resources).filter((id) => /^FlyioDynamoDbAccess\d*[0-9A-F]{8}$/.test(id));
    const policyIndex = (id: string) => Number(/^FlyioDynamoDbAccess(\d*)[0-9A-F]{8}$/.exec(id)![1] || '1') - 1;
    const resourcesOf = (id: string) => list<any>(template.Resources[id].Properties.PolicyDocument.Statement).flatMap((s) => list(s.Resource));
    assert.ok(policies.length >= 2);
    assert.ok(!JSON.stringify(template).includes('SystemVendorApiKeys'));

    // A created table is imported by the export that names its ARN.
    const exportOf = new Map<string, string>(
      Object.values<any>(dynamoTemplate.Outputs ?? {})
        .filter((o) => o.Export && o.Value?.['Fn::GetAtt']?.[1] === 'Arn')
        .map((o) => [o.Value['Fn::GetAtt'][0], o.Export.Name])
    );
    let checked = 0;
    dynamo.dynamoDbTableList.forEach((table, position) => {
      if (table.tableName === 'SystemVendorApiKeys') return;
      const exportName = exportOf.get(dynamo.getLogicalId(table.node.defaultChild as cdk.CfnElement));
      assert.ok(exportName, `table at ${position} is exported`);
      const holders = policies.filter((id) => resourcesOf(id).some((r) => JSON.stringify(r).includes(`"${exportName}"`)));
      assert.deepEqual(holders.map(policyIndex), [Math.floor(position / 40)], `table at ${position}`);
      checked++;
    });
    assert.equal(checked, dynamo.dynamoDbTableList.length - 1);
  });

  const keysOf = (t: any) =>
    resourcesOfType(t, 'AWS::IAM::AccessKey').map(([id, k]) => ({ id, user: JSON.stringify(k.Properties.UserName), serial: k.Properties.Serial }));
  const secretKeyRef = (t: any, secretName: string) => {
    const [, secret] = resourcesOfType(t, 'AWS::SecretsManager::Secret').find(([, s]) => s.Properties.Name === secretName)!;
    return JSON.stringify(secret.Properties.SecretString).match(/"Ref":"([A-Za-z0-9]+)"/)?.[1];
  };
  const names = flyioSecretNames(stage);

  test(`${stage}: the keys printed in CI logs before UA-678 are gone, and the secrets carry generation 1 (UA-678)`, () => {
    assert.deepEqual(FLY_ACCESS_KEY_GENERATIONS[stage], [1]);
    const keys = keysOf(template);
    assert.equal(keys.length, 2);
    assert.ok(keys.every((k) => /G1/.test(k.id) && k.serial === undefined), JSON.stringify(keys));
    assert.match(secretKeyRef(template, names.proxyAwsAccessKey) ?? '', /^FlyioUserAccessKeyG1/);
    assert.match(secretKeyRef(template, names.retrievalAwsAccessKey) ?? '', /^RetrievalServerAccessKeyG1/);
  });

  test(`${stage}: dropping generation 0 leaves the secrets on the keys the apps already use (UA-678)`, () => {
    const before = toJson(buildStacks(stage, { accessKeyGenerations: [0, 1] }).iam);
    assert.equal(keysOf(before).length, 4);
    assert.equal(secretKeyRef(template, names.proxyAwsAccessKey), secretKeyRef(before, names.proxyAwsAccessKey));
    assert.equal(secretKeyRef(template, names.retrievalAwsAccessKey), secretKeyRef(before, names.retrievalAwsAccessKey));
  });

  test(`${stage}: a third key generation is refused, since IAM allows two keys per user (UA-678)`, () => {
    assert.throws(() => buildStacks(stage, { accessKeyGenerations: [0, 1, 2] }), /one or two access key generations/);
    assert.throws(() => buildStacks(stage, { accessKeyGenerations: [] }), /one or two access key generations/);
  });
}
