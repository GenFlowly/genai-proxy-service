import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { STAGES } from '@genflowly/cdk-commons';
import { CDK_BOOTSTRAP_QUALIFIER, RESOURCE_NAMES } from './constants';
import { flyioSecretNames } from './flyio-iam-stack';

const GITHUB_OIDC_ISSUER = 'token.actions.githubusercontent.com';
const STS_AUDIENCE = 'sts.amazonaws.com';

// The GitHub environment the read-only security scan (Prowler) runs in.
export const SECURITY_SCAN_ENVIRONMENT = 'security-scan';

export interface GitHubOidcStackProps extends cdk.StackProps {
    stage: STAGES;
    /** owner/name of the only repository whose workflows may assume the roles. */
    repository: string;
    /** An IAM OIDC provider for GitHub that already exists in the account; one is created when absent. */
    oidcProviderArn?: string;
    /** The Mac app's release bucket the release workflows write; defaults to the S3 stack's name for it. */
    desktopReleasesBucketName?: string;
    /** Name prefix of the ECR repositories the encoding workflows push images to. */
    encodingRepositoryPrefix?: string;
}

// Roles GitHub Actions assumes through OIDC instead of the GitHubActions user's static key
// (UA-694). Each role trusts one repository and one GitHub environment, so a job outside that
// environment (another branch's job without it, a fork, another repository) cannot assume it.
export class GitHubOidcStack extends cdk.Stack {
    public readonly deployRole: iam.Role;
    public readonly securityAuditRole: iam.Role;

    constructor(scope: Construct, id: string, props: GitHubOidcStackProps) {
        super(scope, id, props);

        const provider = props.oidcProviderArn
            ? iam.OidcProviderNative.fromOidcProviderArn(this, 'GitHubOidcProvider', props.oidcProviderArn)
            : new iam.OidcProviderNative(this, 'GitHubOidcProvider', {
                  url: `https://${GITHUB_OIDC_ISSUER}`,
                  clientIds: [STS_AUDIENCE],
              });

        const githubEnvironment = (environment: string) =>
            new iam.OpenIdConnectPrincipal(provider, {
                StringEquals: {
                    [`${GITHUB_OIDC_ISSUER}:aud`]: STS_AUDIENCE,
                    [`${GITHUB_OIDC_ISSUER}:sub`]: `repo:${props.repository}:environment:${environment}`,
                },
            });

        const partition = cdk.Aws.PARTITION;
        const region = cdk.Aws.REGION;
        const account = cdk.Aws.ACCOUNT_ID;
        const releasesBucket =
            props.desktopReleasesBucketName ?? `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-desktop-releases`;
        const encodingRepositories = props.encodingRepositoryPrefix ?? `encoding-service-${props.stage}-`;
        const secretNames = flyioSecretNames(props.stage);

        // What the stage's deploy and release workflows do with AWS: everything CloudFormation
        // changes goes through the CDK bootstrap roles; the rest is reading stack outputs, the
        // Fly apps' secrets, the Mac release bucket and pushing the encoding images. A session
        // lasts up to 2 hours because the Mac release signs and notarizes before it uploads.
        this.deployRole = new iam.Role(this, 'GitHubDeployRole', {
            roleName: `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-github-deploy`,
            description: `GitHub Actions deploys from the ${props.stage} environment of ${props.repository}`,
            assumedBy: githubEnvironment(props.stage),
            maxSessionDuration: cdk.Duration.hours(2),
        });

        new iam.ManagedPolicy(this, 'GitHubDeployPolicy', {
            roles: [this.deployRole],
            statements: [
                new iam.PolicyStatement({
                    sid: 'AssumeCdkBootstrapRoles',
                    actions: ['sts:AssumeRole', 'sts:TagSession'],
                    resources: [`arn:${partition}:iam::${account}:role/cdk-${CDK_BOOTSTRAP_QUALIFIER}-*`],
                }),
                new iam.PolicyStatement({
                    sid: 'ReadCdkBootstrapVersion',
                    actions: ['ssm:GetParameter'],
                    resources: [`arn:${partition}:ssm:${region}:${account}:parameter/cdk-bootstrap/*`],
                }),
                new iam.PolicyStatement({
                    sid: 'ReadStacks',
                    actions: ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate'],
                    resources: [
                        `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-*`,
                        'encoding-service-*',
                        'CDKToolkit',
                    ].map((stack) => `arn:${partition}:cloudformation:${region}:${account}:stack/${stack}/*`),
                }),
                new iam.PolicyStatement({
                    sid: 'ReadFlySecrets',
                    actions: ['secretsmanager:GetSecretValue'],
                    // Secrets Manager appends six random characters to a secret's name in its ARN.
                    resources: Object.values(secretNames).map(
                        (name) => `arn:${partition}:secretsmanager:${region}:${account}:secret:${name}-??????`
                    ),
                }),
                new iam.PolicyStatement({
                    sid: 'WriteDesktopReleases',
                    actions: ['s3:GetObject', 's3:PutObject'],
                    resources: [`arn:${partition}:s3:::${releasesBucket}/*`],
                }),
                new iam.PolicyStatement({
                    sid: 'ListDesktopReleases',
                    actions: ['s3:ListBucket'],
                    resources: [`arn:${partition}:s3:::${releasesBucket}`],
                }),
                new iam.PolicyStatement({
                    sid: 'EcrLogin',
                    // GetAuthorizationToken has no resource-level permissions.
                    actions: ['ecr:GetAuthorizationToken'],
                    resources: ['*'],
                }),
                new iam.PolicyStatement({
                    sid: 'PushEncodingImages',
                    actions: [
                        'ecr:BatchCheckLayerAvailability',
                        'ecr:BatchGetImage',
                        'ecr:GetDownloadUrlForLayer',
                        'ecr:InitiateLayerUpload',
                        'ecr:UploadLayerPart',
                        'ecr:CompleteLayerUpload',
                        'ecr:PutImage',
                    ],
                    resources: [`arn:${partition}:ecr:${region}:${account}:repository/${encodingRepositories}*`],
                }),
            ],
        });

        // Read-only account inventory for a scheduled security scan; reads no data or secret values.
        this.securityAuditRole = new iam.Role(this, 'GitHubSecurityAuditRole', {
            roleName: `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-github-security-audit`,
            description: `Read-only security scan from the ${SECURITY_SCAN_ENVIRONMENT} environment of ${props.repository}`,
            assumedBy: githubEnvironment(SECURITY_SCAN_ENVIRONMENT),
            managedPolicies: [
                iam.ManagedPolicy.fromAwsManagedPolicyName('SecurityAudit'),
                iam.ManagedPolicy.fromAwsManagedPolicyName('job-function/ViewOnlyAccess'),
            ],
        });

        new cdk.CfnOutput(this, 'GitHubDeployRoleArn', {
            value: this.deployRole.roleArn,
            description: `Set as AWS_DEPLOY_ROLE_ARN in the GitHub ${props.stage} environment`,
        });

        new cdk.CfnOutput(this, 'GitHubSecurityAuditRoleArn', {
            value: this.securityAuditRole.roleArn,
            description: `Role for the security scan in the GitHub ${SECURITY_SCAN_ENVIRONMENT} environment`,
        });

        new cdk.CfnOutput(this, 'GitHubOidcProviderArn', {
            value: provider.oidcProviderArn,
        });
    }
}
