import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { GITHUB_ACTIONS_IAM_USER } from '@genflowly/cdk-commons';
import { FLY_ACCESS_KEY_SERIAL, flyioSecretNames } from '../lib/flyio-iam-stack';
import { buildStacks, list, logicalIdOf, resourcesOfType, statements, STAGES_UNDER_TEST, toJson, walk } from './stacks';

for (const stage of STAGES_UNDER_TEST) {
  const { kms: kmsStack, iam: iamStack, bootstrap } = buildStacks(stage);
  const template = toJson(iamStack);
  const kmsTemplate = toJson(kmsStack);
  const bootstrapTemplate = toJson(bootstrap);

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
    assert.ok(Object.keys(bootstrapTemplate.Outputs).every((name) => !/SECRET/.test(name)));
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

  test(`${stage}: only the GitHub deploy user may read the Fly secrets, by their exact ARNs (UA-678, UA-679)`, () => {
    const names = flyioSecretNames(stage);
    const secretRefs = [names.proxyAwsAccessKey, names.retrievalAwsAccessKey, names.engineServiceKey].map((n) => ({
      Ref: secretOf(n)[0],
    }));
    const grants = statements(template).filter((s) =>
      list<string>(s.statement.Action).some((a) => a.startsWith('secretsmanager:'))
    );
    assert.equal(grants.length, 1);
    assert.deepEqual(grants[0].users, [GITHUB_ACTIONS_IAM_USER]);
    assert.equal(grants[0].statement.Effect, 'Allow');
    assert.deepEqual(list(grants[0].statement.Action), ['secretsmanager:GetSecretValue']);
    assert.deepEqual(
      list<any>(grants[0].statement.Resource).map((r) => JSON.stringify(r)).sort(),
      secretRefs.map((r) => JSON.stringify(r)).sort()
    );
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

  test(`${stage}: both access keys follow FLY_ACCESS_KEY_SERIAL, so raising it replaces them (UA-678)`, () => {
    const serials = (t: any) => resourcesOfType(t, 'AWS::IAM::AccessKey').map(([, k]) => k.Properties.Serial);
    assert.deepEqual(serials(template), [FLY_ACCESS_KEY_SERIAL[stage] || undefined, FLY_ACCESS_KEY_SERIAL[stage] || undefined]);
    const next = FLY_ACCESS_KEY_SERIAL[stage] + 1;
    assert.deepEqual(serials(toJson(buildStacks(stage, { accessKeySerial: next }).iam)), [next, next]);
  });
}
