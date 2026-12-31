import * as cdk from "aws-cdk-lib";
import { STAGES } from "@genflowly/cdk-commons";
import { Construct } from "constructs";
import { CfnOutput, RemovalPolicy } from "aws-cdk-lib";
import { IRepository, Repository } from "aws-cdk-lib/aws-ecr";
import { ArnPrincipal } from "aws-cdk-lib/aws-iam";
import { RESOURCE_NAMES } from "./constants";

export interface EcrStackProps extends cdk.StackProps {
    stage: STAGES;
    /**
     * IAM user or role the deploy pipeline pushes images as, granted pull and
     * push on the index's repository. Docker 29 (containerd image store) checks
     * the manifest with a HEAD before pushing it, which needs ecr:BatchGetImage.
     */
    deployPrincipalArn?: string;
}

export class EcrStack extends cdk.Stack {

    public readonly indexRepo: IRepository;

    constructor(scope: Construct, id: string, props: EcrStackProps) {
        super(scope, id, props);

        // Use DESTROY for development, RETAIN for production
        const removalPolicy = props.stage === STAGES.BETA ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN;
        // Every image is scanned when pushed, and the last three stay as
        // rollback targets. Tags stay mutable while the deploy workflows
        // move a '<name>-latest' tag on every push.
        const repositoryOptions = {
            removalPolicy,
            imageScanOnPush: true,
            lifecycleRules: [{ maxImageCount: 3 }],
        };

        // Unified index Lambdas (indexer, workers, schema, heartbeat): one image
        this.indexRepo = new Repository(this, 'IndexLambdaRepo', {
            repositoryName: `${RESOURCE_NAMES.ENCODING_SERVICE}-${props.stage}-index-repo`,
            ...repositoryOptions,
        });

        if (props.deployPrincipalArn) {
            this.indexRepo.grantPullPush(new ArnPrincipal(props.deployPrincipalArn));
        }

        // Outputs
        new CfnOutput(this, 'IndexRepoUri', {
            value: this.indexRepo.repositoryUri,
        });

    }
}

