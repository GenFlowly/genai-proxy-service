import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { STAGES } from '@genflowly/cdk-commons';
import { DynamoDBStack } from '../lib/dynamodb-stack';
import { KmsStack } from '../lib/kms-stack';
import { S3Stack } from '../lib/s3-stack';
import { FlyioIamStack, FlyioIamStackProps } from '../lib/flyio-iam-stack';
import { OneTimeDeploymentPerStageStack } from '../lib/oneTimeDeploymentPerStage-stack';

export const STAGES_UNDER_TEST = [STAGES.BETA, STAGES.PROD];

// The stacks as bin/cdk.ts builds them, for one stage.
export function buildStacks(stage: STAGES, iamProps: Partial<FlyioIamStackProps> = {}) {
  const app = new cdk.App();
  const dynamo = new DynamoDBStack(app, 'Dynamo', {});
  const kms = new KmsStack(app, 'Kms', { stage });
  const s3 = new S3Stack(app, 'S3', { stage });
  const iam = new FlyioIamStack(app, 'FlyioIam', {
    stage,
    dynamoDbTableList: dynamo.dynamoDbTableList,
    kmsKey: kms.kmsKey,
    sealingKey: kms.sealingKey,
    attachmentsBucket: s3.attachmentsBucket,
    desktopReleasesBucket: s3.desktopReleasesBucket,
    ...iamProps,
  });
  const bootstrap = new OneTimeDeploymentPerStageStack(app, 'Bootstrap', { stage });
  return { app, dynamo, kms, s3, iam, bootstrap };
}

export const toJson = (stack: cdk.Stack): any => Template.fromStack(stack).toJSON();

export const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export interface FoundStatement {
  policyId: string;
  users: any[];
  roles: any[];
  statement: any;
}

// Every statement of the template's IAM policies (inline and managed), with what they attach to.
export function statements(template: any): FoundStatement[] {
  return Object.entries<any>(template.Resources)
    .filter(([, r]) => r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy')
    .flatMap(([policyId, r]) =>
      list<any>(r.Properties.PolicyDocument.Statement).map((statement) => ({
        policyId,
        users: list(r.Properties.Users),
        roles: list(r.Properties.Roles),
        statement,
      }))
    );
}

export const resourcesOfType = (template: any, type: string): [string, any][] =>
  Object.entries<any>(template.Resources).filter(([, r]) => r.Type === type);

export function logicalIdOf(template: any, type: string, prefix: string): string {
  const ids = resourcesOfType(template, type)
    .map(([id]) => id)
    .filter((id) => id.startsWith(prefix));
  if (ids.length !== 1) throw new Error(`expected one ${type} ${prefix}*, found ${ids.join(', ') || 'none'}`);
  return ids[0];
}

// Every value inside a CloudFormation expression, depth first.
export function* walk(value: any): Generator<any> {
  yield value;
  if (Array.isArray(value)) for (const v of value) yield* walk(v);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) yield* walk(v);
}

// CloudFormation joins with the pseudo parameters; tests read the ARNs as literal strings.
export const flat = (value: any): any => {
  if (Array.isArray(value)) return value.map(flat);
  if (value && typeof value === 'object') {
    if (value['Fn::Join']) return value['Fn::Join'][1].map(flat).join(value['Fn::Join'][0]);
    if (value.Ref?.startsWith('AWS::')) return `<${value.Ref.slice(5)}>`;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, flat(v)]));
  }
  return value;
};
