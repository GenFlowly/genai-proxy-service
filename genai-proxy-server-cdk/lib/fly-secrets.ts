import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { IKey } from 'aws-cdk-lib/aws-kms';
import { STAGES } from '@genflowly/cdk-commons';
import { PYTHON_LAMBDA_RUNTIME, RESOURCE_NAMES } from './constants';

/**
 * The Parameter Store names of the Fly apps' credentials. The proxy deploy workflows spell them out;
 * test/fly-secrets.test.ts keeps the two the same.
 */
export const flySecretNames = (stage: STAGES) => ({
    proxyAwsAccessKey: `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${stage}-proxy-aws-access-key`,
    retrievalAwsAccessKey: `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${stage}-retrieval-aws-access-key`,
    engineServiceKey: `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${stage}-engine-service-key`,
});

const parameterArn = (name: string) => `arn:${cdk.Aws.PARTITION}:ssm:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:parameter/${name}`;

/** One KMS action on the key, only for the named parameters: the key also protects customers' vendor keys. */
const keyForParameters = (action: string, kmsKey: IKey, parameters: string[]) =>
    new iam.PolicyStatement({
        actions: [action],
        resources: [kmsKey.keyArn],
        conditions: { StringEquals: { 'kms:EncryptionContext:PARAMETER_ARN': parameters.map(parameterArn) } },
    });

export interface FlySecretsProps {
    stage: STAGES;
    kmsKey: IKey;
    users: iam.IUser[];
    /** The role the proxy deploy workflows sign in as; the only reader. */
    deployRoleName: string;
}

/**
 * The Fly apps' credentials as SecureStrings. A Lambda makes them (lambda/fly_secrets), since neither the
 * template nor a stack event may carry a value (UA-678).
 */
export class FlySecrets extends Construct {
    readonly maker: lambda.Function;
    readonly logGroup: logs.LogGroup;
    private readonly makerPolicy: iam.ManagedPolicy;

    constructor(scope: Construct, id: string, private readonly props: FlySecretsProps) {
        super(scope, id);
        const functionName = `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-fly-secrets`;
        const names = flySecretNames(props.stage);
        const parameters = Object.values(names);

        this.logGroup = new logs.LogGroup(this, 'Logs', {
            logGroupName: `/aws/lambda/${functionName}`,
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const role = new iam.Role(this, 'Role', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
        this.makerPolicy = new iam.ManagedPolicy(this, 'MakerPolicy', {
            roles: [role],
            statements: [
                new iam.PolicyStatement({
                    actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
                    resources: [this.logGroup.logGroupArn],
                }),
                new iam.PolicyStatement({
                    actions: ['iam:CreateAccessKey', 'iam:DeleteAccessKey'],
                    resources: props.users.map((user) => user.userArn),
                }),
                new iam.PolicyStatement({
                    actions: ['ssm:PutParameter', 'ssm:DeleteParameter'],
                    resources: parameters.map(parameterArn),
                }),
                keyForParameters('kms:Encrypt', props.kmsKey, parameters),
            ],
        });
        this.maker = new lambda.Function(this, 'Maker', {
            functionName,
            runtime: PYTHON_LAMBDA_RUNTIME,
            architecture: lambda.Architecture.ARM_64,
            handler: 'handler.handler',
            code: lambda.Code.fromAsset(path.join(__dirname, '..', 'lambda', 'fly_secrets'), {
                exclude: ['tests', '__pycache__', '*.pyc'],
            }),
            memorySize: 128,
            timeout: cdk.Duration.minutes(5),
            // A repeated call would make a second key.
            retryAttempts: 0,
            role,
            logGroup: this.logGroup,
        });

        // Here and not in GitHubOidcStack, which is deployed by hand: a deploy that moves a value
        // may read it from its new place.
        new iam.ManagedPolicy(this, 'DeployRead', {
            roles: [iam.Role.fromRoleName(this, 'DeployRole', props.deployRoleName)],
            statements: [
                new iam.PolicyStatement({
                    actions: ['ssm:GetParameter'],
                    resources: parameters.map(parameterArn),
                }),
                // The key it replaced, which the engine still accepts while the proxy deploys.
                new iam.PolicyStatement({
                    actions: ['ssm:GetParameterHistory'],
                    resources: [parameterArn(names.engineServiceKey)],
                }),
                keyForParameters('kms:Decrypt', props.kmsKey, parameters),
            ],
        });
    }

    /** An access key of the user, stored under the name; its ref is the key's id. */
    accessKey(id: string, user: iam.IUser, generation: number, parameterName: string): cdk.CustomResource {
        return this.made(id, 'Custom::FlyAccessKey', { UserName: user.userName, Generation: generation, ParameterName: parameterName });
    }

    /** 64 random letters and digits, made once and then kept. */
    sharedKey(id: string, parameterName: string): cdk.CustomResource {
        return this.made(id, 'Custom::FlySharedKey', { ParameterName: parameterName });
    }

    private made(id: string, resourceType: string, properties: Record<string, unknown>): cdk.CustomResource {
        const resource = new cdk.CustomResource(this, id, {
            serviceToken: this.maker.functionArn,
            resourceType,
            serviceTimeout: cdk.Duration.minutes(10),
            properties: { ...properties, KeyId: this.props.kmsKey.keyArn },
        });
        resource.node.addDependency(this.makerPolicy);
        return resource;
    }
}
