import * as cdk from 'aws-cdk-lib';
import { IConstruct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { AwsSolutionsChecks, HIPAASecurityChecks } from 'cdk-nag';
import { STAGES } from '@genflowly/cdk-commons';

/**
 * Acknowledges one cdk-nag rule on a construct and everything under it: `<Pack>-<Rule>` covers every
 * finding of the rule there, `<Pack>-<Rule>[<finding>]` only that finding.
 */
export function acknowledgeNag(scope: IConstruct, rule: string, reason: string): void {
    cdk.Validations.of(scope).acknowledge({ id: rule, reason });
}

const STATIC_DEPLOY_USER = 'GitHub Actions deploys as a static IAM user with access keys; the OIDC role replaces it (UA-694)';
const STATIC_FLY_USERS = 'The Fly.io apps sign in with static IAM user keys; roles assumed through Fly OIDC replace them (UA-678)';
const NAMED_RESOURCES_ONLY = 'Each wildcard is the objects of one named bucket or the indexes of one named table; no action is a wildcard';
const ACCESS_KEY_SECRET = 'Holds an IAM user access key, replaced by adding a key generation (FLY_ACCESS_KEY_GENERATIONS), not by a rotation Lambda; the static users are retired by UA-678 and UA-694';
const FLY_MANAGED_POLICIES = /^(FlyioDynamoDbAccess\d*|FlyioAttachmentsBucketAccess|FlyioDesktopReleasesRead|RetrievalAttachmentsBucketAccess|ProxyCustomerDocumentsPurge)$/;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

/** True while the user's inline policy allows `*` only for lambda:InvokeFunction, the grant UA-708 removes. */
function onlyLambdaInvokeOnEveryResource(user: iam.User): boolean {
    const policy = user.node.tryFindChild('DefaultPolicy');
    if (!(policy instanceof iam.Policy)) return false;
    const statements: any[] = cdk.Stack.of(user).resolve(policy.document.toJSON())?.Statement ?? [];
    const onEvery = statements.filter((s) => s.Effect === 'Allow' && list(s.Resource).includes('*'));
    return onEvery.length > 0 && onEvery.every((s) => list(s.Action).every((action) => action === 'lambda:InvokeFunction'));
}

/** A resource rendered as text, each token (a reference to another resource or a pseudo parameter) as <T>. */
function rendered(resource: unknown): string {
    if (typeof resource === 'string') return resource;
    const parts = (resource as any)?.['Fn::Join']?.[1];
    if (Array.isArray(parts)) return parts.map((part) => (typeof part === 'string' ? part : '<T>')).join('');
    return JSON.stringify(resource).includes('*') ? '*' : '<T>';
}

/**
 * A resource whose only wildcard ends a path under one named resource: a referenced table's indexes,
 * a referenced bucket's objects (or a prefix of them), or the objects of a bucket named in full.
 */
function isScopedWildcard(resource: unknown): boolean {
    const text = rendered(resource);
    if (!text.includes('*')) return true;
    if (text.indexOf('*') !== text.length - 1) return false;
    return text.includes('<T>/') || /^arn:(<T>|aws[a-z-]*):s3:::[a-z0-9][a-z0-9.-]+\//.test(text);
}

/** True while every Allow in the policy names its actions and wildcards only a named resource's indexes or objects. */
function onlyScopedWildcards(policy: iam.ManagedPolicy): boolean {
    const statements: any[] = cdk.Stack.of(policy).resolve(policy.document.toJSON())?.Statement ?? [];
    return statements.every((s) => s.Effect !== 'Allow'
        || (list(s.Action).every((action) => typeof action === 'string' && !action.includes('*'))
            && list(s.Resource).every(isScopedWildcard)));
}

/** The deploy role's scoped wildcards (GitHubOidcStack, UA-694): bootstrap roles and version, its stacks, images, release objects. */
function deployRoleFindings(stage: STAGES): string[] {
    const arn = (rest: string) => `AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:${rest}]`;
    return [
        'AwsSolutions-IAM5[Resource::*]',
        arn('iam::<AWS::AccountId>:role/cdk-hnb659fds-*'),
        arn('ssm:<AWS::Region>:<AWS::AccountId>:parameter/cdk-bootstrap/*'),
        arn('cloudformation:<AWS::Region>:<AWS::AccountId>:stack/gen-ai-proxy-service-*/*'),
        arn('cloudformation:<AWS::Region>:<AWS::AccountId>:stack/encoding-service-*/*'),
        arn('cloudformation:<AWS::Region>:<AWS::AccountId>:stack/CDKToolkit/*'),
        arn(`s3:::gen-ai-proxy-service-${stage}-desktop-releases/*`),
        arn(`ecr:<AWS::Region>:<AWS::AccountId>:repository/encoding-service-${stage}-*`),
        arn('dynamodb:<AWS::Region>:<AWS::AccountId>:table/*'),
    ];
}

/**
 * Acknowledges findings in stacks whose files other changes own, by stack and construct id, at synth
 * time: a construct that is gone acknowledges nothing, so its findings surface on whatever replaces it.
 */
class TrackedFindings implements cdk.IAspect {
    constructor(private readonly stage: STAGES) {}

    visit(node: IConstruct): void {
        const stack = node.node.scope;
        if (!stack || !cdk.Stack.isStack(stack)) return;
        const id = node.node.id;
        switch (stack.node.id) {
            case 'BootstrapStack':
                // @genflowly/cdk-commons names them GitHubActions-<stage> and GitHubActionsPolicy-<a stage>.
                if (node instanceof iam.User && id.startsWith('GitHubActions-')) {
                    acknowledgeNag(node, 'HIPAA.Security-IAMUserGroupMembership', STATIC_DEPLOY_USER);
                }
                if (node instanceof iam.Policy && id.startsWith('GitHubActionsPolicy-')) {
                    for (const rule of ['HIPAA.Security-IAMUserNoPolicies', 'HIPAA.Security-IAMNoInlinePolicy', 'AwsSolutions-IAM5[Resource::*]']) {
                        acknowledgeNag(node, rule, STATIC_DEPLOY_USER);
                    }
                }
                if (node instanceof secretsmanager.Secret) this.accessKeySecret(node);
                break;
            case 'gen-ai-proxy-service-FlyioIamStack':
                if (node instanceof iam.User && (id === 'FlyioServiceUser' || id === 'RetrievalServerUser')) {
                    for (const rule of ['HIPAA.Security-IAMUserGroupMembership', 'HIPAA.Security-IAMUserNoPolicies', 'HIPAA.Security-IAMNoInlinePolicy']) {
                        acknowledgeNag(node, rule, STATIC_FLY_USERS);
                    }
                }
                if (node instanceof iam.User && id === 'FlyioServiceUser' && onlyLambdaInvokeOnEveryResource(node)) {
                    acknowledgeNag(node, 'AwsSolutions-IAM5[Resource::*]', 'lambda:InvokeFunction on every function; removed by UA-708');
                }
                if (node instanceof iam.ManagedPolicy) {
                    acknowledgeNag(node, 'HIPAA.Security-IAMUserNoPolicies', `${STATIC_FLY_USERS}; ${STATIC_DEPLOY_USER}`);
                    if (FLY_MANAGED_POLICIES.test(id) && onlyScopedWildcards(node)) acknowledgeNag(node, 'AwsSolutions-IAM5', NAMED_RESOURCES_ONLY);
                }
                if (node instanceof secretsmanager.Secret) this.accessKeySecret(node);
                break;
            case 'gen-ai-proxy-service-GitHubOidcStack':
                if (node instanceof iam.ManagedPolicy && id === 'GitHubDeployPolicy') {
                    for (const rule of deployRoleFindings(this.stage)) {
                        acknowledgeNag(node, rule, 'ecr:GetAuthorizationToken has no resource; the table wildcard allows only DescribeTable and DescribeContinuousBackups for the post-deploy hardening check (UA-692); every other wildcard is a name prefix of the stage\'s own roles, stacks, images, release objects or secrets (UA-694)');
                    }
                }
                if (node instanceof iam.Role && id === 'GitHubSecurityAuditRole') {
                    for (const policy of ['SecurityAudit', 'job-function/ViewOnlyAccess']) {
                        acknowledgeNag(node, `AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/${policy}]`,
                            'The security scan needs read-only inventory of every service; AWS keeps these policies current (UA-694)');
                    }
                }
                break;
        }
    }

    private accessKeySecret(secret: secretsmanager.Secret) {
        const reason = secret.node.id === 'EngineServiceKeySecret'
            ? 'A generated signing key the proxy and engine share; it is replaced by a new secret version, not by a rotation Lambda (UA-679)'
            : ACCESS_KEY_SECRET;
        acknowledgeNag(secret, 'AwsSolutions-SMG4', reason);
        acknowledgeNag(secret, 'HIPAA.Security-SecretsManagerRotationEnabled', reason);
        acknowledgeNag(secret, 'HIPAA.Security-SecretsManagerUsingKMSKey',
            'Encrypted with the account\'s aws/secretsmanager key; IAM limits who may read each named secret (UA-678)');
    }
}

/** Runs the AwsSolutions and HIPAA Security packs on every synth of the app: an unacknowledged finding fails it. */
export function checkWithNagPacks(app: cdk.App, stage: STAGES): void {
    cdk.Validations.of(app).addPlugins(new AwsSolutionsChecks(app), new HIPAASecurityChecks(app));
    cdk.Aspects.of(app).add(new TrackedFindings(stage));
}
