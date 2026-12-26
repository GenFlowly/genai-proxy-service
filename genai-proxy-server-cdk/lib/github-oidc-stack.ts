import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { STAGES } from '@genflowly/cdk-commons';
import { CDK_BOOTSTRAP_QUALIFIER, RESOURCE_NAMES } from './constants';
import { flyioSecretNames } from './flyio-iam-stack';

const GITHUB_OIDC_ISSUER = 'token.actions.githubusercontent.com';
const STS_AUDIENCE = 'sts.amazonaws.com';

// The branches whose jobs may assume each stage's deploy role. Production deploys only from
// main; development deploys, and the Mac publishes that target development, run from any
// branch, never from a pull request or a tag.
export const DEPLOY_BRANCHES: Record<STAGES, string> = {
    [STAGES.BETA]: '*',
    [STAGES.GAMMA]: '*',
    [STAGES.PROD]: 'main',
};

// The roles trust the branch, not a GitHub environment: on a private repository on GitHub
// Free, environments and their branch rules are ignored. The repository's OIDC subject is
// set once, before the first OIDC run, to carry the branch:
//   gh api -X PUT repos/<owner>/<name>/actions/oidc/customization/sub \
//     -F use_default=false -f 'include_claim_keys[]=repo' -f 'include_claim_keys[]=ref'
// so every job's subject is repo:<owner>/<name>:ref:<ref>, whatever environment it names.
export const oidcSubject = (repository: string, branch: string) => `repo:${repository}:ref:refs/heads/${branch}`;

// The repository variable each stage's workflows read the deploy role's ARN from.
export const deployRoleVariable = (stage: STAGES) => `AWS_DEPLOY_ROLE_ARN_${stage.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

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
// (UA-694). Each role trusts one repository and its stage's branches, so a job on another
// branch, from a pull request, a tag, a fork or another repository cannot assume it.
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

        const githubBranch = (branch: string) => {
            const subject = { [`${GITHUB_OIDC_ISSUER}:sub`]: oidcSubject(props.repository, branch) };
            return new iam.OpenIdConnectPrincipal(provider, {
                StringEquals: {
                    [`${GITHUB_OIDC_ISSUER}:aud`]: STS_AUDIENCE,
                    ...(branch.includes('*') ? {} : subject),
                },
                ...(branch.includes('*') ? { StringLike: subject } : {}),
            });
        };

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
            assumedBy: githubBranch(DEPLOY_BRANCHES[props.stage]),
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
                    actions: ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate', 'cloudformation:ListStackResources'],
                    resources: [
                        `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-*`,
                        'encoding-service-*',
                        'CDKToolkit',
                    ].map((stack) => `arn:${partition}:cloudformation:${region}:${account}:stack/${stack}/*`),
                }),
                // The deploy checks every table it manages is KMS-encrypted, PITR-enabled and
                // deletion-protected after the DynamoDB stack deploy (UA-692).
                new iam.PolicyStatement({
                    sid: 'CheckTableHardening',
                    actions: ['dynamodb:DescribeTable', 'dynamodb:DescribeContinuousBackups'],
                    resources: [`arn:${partition}:dynamodb:${region}:${account}:table/*`],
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
            description: `Read-only security scan from the main branch of ${props.repository}`,
            assumedBy: githubBranch('main'),
            managedPolicies: [
                iam.ManagedPolicy.fromAwsManagedPolicyName('SecurityAudit'),
                iam.ManagedPolicy.fromAwsManagedPolicyName('job-function/ViewOnlyAccess'),
            ],
        });

        new cdk.CfnOutput(this, 'GitHubDeployRoleArn', {
            value: this.deployRole.roleArn,
            description: `Set as the repository variable ${deployRoleVariable(props.stage)}`,
        });

        new cdk.CfnOutput(this, 'GitHubSecurityAuditRoleArn', {
            value: this.securityAuditRole.roleArn,
            description: 'Role for the read-only security scan, which runs from main',
        });

        new cdk.CfnOutput(this, 'GitHubOidcProviderArn', {
            value: provider.oidcProviderArn,
        });
    }
}
