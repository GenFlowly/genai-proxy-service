import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { DynamoDBStack } from '../lib/dynamodb-stack';
import { KmsStack } from '../lib/kms-stack';
import { S3Stack } from '../lib/s3-stack';
import { FlyioIamStack } from '../lib/flyio-iam-stack';

// The stacks as bin/cdk.ts builds them.
const app = new cdk.App();
const stage = STAGES.PROD;
const dynamo = new DynamoDBStack(app, 'Dynamo', {});
const kmsStack = new KmsStack(app, 'Kms', { stage });
const s3 = new S3Stack(app, 'S3', { stage });
const iamStack = new FlyioIamStack(app, 'FlyioIam', {
  stage,
  dynamoDbTableList: dynamo.dynamoDbTableList,
  kmsKey: kmsStack.kmsKey,
  sealingKey: kmsStack.sealingKey,
  attachmentsBucket: s3.attachmentsBucket,
  desktopReleasesBucket: s3.desktopReleasesBucket,
});
const template = Template.fromStack(iamStack).toJSON();
const kmsTemplate = Template.fromStack(kmsStack).toJSON();

const list = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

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

// KMS actions the user's policies allow, by the key they name.
function kmsActions(userPrefix: string): Record<string, string[]> {
  const userId = Object.keys(template.Resources).find(
    (id) => template.Resources[id].Type === 'AWS::IAM::User' && id.startsWith(userPrefix)
  );
  assert.ok(userId, `no IAM user ${userPrefix}`);
  const byKey: Record<string, string[]> = {};
  Object.values<any>(template.Resources)
    .filter((r) => r.Type === 'AWS::IAM::Policy' && (r.Properties.Users ?? []).some((u: any) => u.Ref === userId))
    .flatMap((p) => p.Properties.PolicyDocument.Statement)
    .filter((s: any) => s.Effect === 'Allow' && list(s.Action).some((a: string) => a.startsWith('kms:')))
    .forEach((s: any) => {
      for (const resource of list(s.Resource)) {
        (byKey[keyName(resource)] ??= []).push(...list<string>(s.Action));
      }
    });
  Object.values(byKey).forEach((actions) => actions.sort());
  return byKey;
}

test('the proxy only encrypts with the vendor-key key and reads the sealing key\'s public half (UA-508, UA-510, UA-580)', () => {
  assert.deepEqual(kmsActions('FlyioServiceUser'), {
    'vendor-key': ['kms:Encrypt'],
    'sealing-key': ['kms:GetPublicKey'],
  });
});

test('the retrieval server only decrypts, with the vendor-key key and the sealing key (UA-510, UA-580)', () => {
  assert.deepEqual(kmsActions('RetrievalServerUser'), {
    'vendor-key': ['kms:Decrypt'],
    'sealing-key': ['kms:Decrypt'],
  });
});
