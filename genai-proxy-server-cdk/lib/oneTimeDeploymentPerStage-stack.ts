import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from "constructs";
import { STAGES } from "@genflowly/cdk-commons";
import { CDK_DEPLOY_ROLE_NAME } from "./constants";

export interface IamStackProps extends cdk.StackProps {
  stage: STAGES;
}

// Deployed by hand, once per account. GitHub Actions reaches AWS only through the OIDC roles of
// GitHubOidcStack (UA-694): no IAM user or access key is created for it.
export class OneTimeDeploymentPerStageStack extends cdk.Stack {

  constructor(scope: Construct, id: string, props: IamStackProps) {
    super(scope, id, props);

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
  }

}
