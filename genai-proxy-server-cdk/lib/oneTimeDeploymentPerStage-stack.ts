import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from "constructs";
import { setupGitHubActionsForCDKDeployment, STAGES } from "@genflowly/cdk-commons";
import { CDK_DEPLOY_ROLE_NAME, RESOURCE_NAMES } from "./constants";

export interface IamStackProps extends cdk.StackProps {
  stage: STAGES;
}

export class OneTimeDeploymentPerStageStack extends cdk.Stack {

  constructor(scope: Construct, id: string, props: IamStackProps) {
    super(scope, id, props);

    const ghAccessKey = setupGitHubActionsForCDKDeployment(props.stage, this)

    // The key's secret half goes to Secrets Manager only: a stack output keeps it readable by
    // anyone with cloudformation:DescribeStacks and prints it on every deploy (UA-678).
    const ghAccessKeySecretName = `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-github-actions-access-key`;
    new secretsmanager.Secret(this, 'GitHubActionsAccessKeySecret', {
      secretName: ghAccessKeySecretName,
      description: 'AWS access key of the GitHubActions deploy user',
      secretObjectValue: {
        accessKeyId: cdk.SecretValue.unsafePlainText(ghAccessKey.ref),
        secretAccessKey: cdk.SecretValue.resourceAttribute(ghAccessKey.attrSecretAccessKey),
      },
    });

    new cdk.CfnOutput(this, 'AWS_ACCESS_KEY_ID', {
      value: ghAccessKey.ref,
    });

    new iam.CfnRolePolicy(this, 'CdkDeployRolePermissions', {
      roleName: CDK_DEPLOY_ROLE_NAME(this.account, this.region),
      policyName: 'CdkDeployRolePermissions',
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{
          Effect: 'Allow',
          Action: ['cloudformation:DescribeEvents'],
          Resource: '*',
        }]
      }
    });

    console.log(`\n📋 The GitHubActions access key is in Secrets Manager: ${ghAccessKeySecretName}`);
    console.log("   → Update AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY in the GitHub environment's secrets from it\n");
  }

}