import * as cdk from 'aws-cdk-lib';
import { CfnOutput, SecretValue } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';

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

        new CfnOutput(this, 'KeyArn', {
            // ok: cdk-secret-output
            value: user.userArn,
            exportName: 'FlyioUserArn',
        });
    }
}
