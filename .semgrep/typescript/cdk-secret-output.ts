import * as cdk from 'aws-cdk-lib';
import { CfnOutput, SecretValue } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

export class FixtureStack extends cdk.Stack {
    constructor(scope: cdk.App, id: string, props: cdk.StackProps) {
        super(scope, id, props);
        const user = new iam.User(this, 'FlyioUser');
        const accessKey = new iam.AccessKey(this, 'FlyioUserAccessKey', { user });
        const cfnKey = new iam.CfnAccessKey(this, 'CfnKey', { userName: user.userName });

        new cdk.CfnOutput(this, 'FlyioAwsAccessKeyId', {
            // ok: cdk-secret-output
            value: accessKey.accessKeyId,
            description: 'Set this as AWS_ACCESS_KEY_ID in Fly.io secrets',
        });

        new cdk.CfnOutput(this, 'FlyioAwsSecretAccessKey', {
            // ruleid: cdk-secret-output
            value: accessKey.secretAccessKey.unsafeUnwrap(),
            description: 'Set this as AWS_SECRET_ACCESS_KEY in Fly.io secrets',
        });

        new CfnOutput(this, 'CfnSecret', {
            // ruleid: cdk-secret-output
            value: cfnKey.attrSecretAccessKey,
        });

        new CfnOutput(this, 'Joined', {
            // ruleid: cdk-secret-output
            value: cdk.Fn.join(':', [user.userName, SecretValue.secretsManager('db').unsafeUnwrap()]),
        });

        const secret = cfnKey.attrSecretAccessKey;
        new cdk.CfnOutput(this, 'ViaVariable', {
            // ruleid: cdk-secret-output
            value: secret,
        });

        const joined = `${user.userName}:${accessKey.secretAccessKey.unsafeUnwrap()}`;
        new CfnOutput(this, 'ViaTemplate', {
            // ruleid: cdk-secret-output
            value: joined,
        });

        // ruleid: cdk-secret-output
        this.exportValue(cfnKey.attrSecretAccessKey);

        const keyId = accessKey.accessKeyId;
        new CfnOutput(this, 'KeyIdViaVariable', {
            // ok: cdk-secret-output
            value: keyId,
        });

        const stored = new secretsmanager.Secret(this, 'StoredKey', {
            secretObjectValue: { secretAccessKey: accessKey.secretAccessKey },
        });
        new CfnOutput(this, 'StoredKeyArn', {
            // ok: cdk-secret-output
            value: stored.secretArn,
        });
        new CfnOutput(this, 'StoredKeyValue', {
            // ruleid: cdk-secret-output
            value: stored.secretValue.unsafeUnwrap(),
        });

        new CfnOutput(this, 'KeyArn', {
            // ok: cdk-secret-output
            value: user.userArn,
            exportName: 'FlyioUserArn',
        });
    }
}
