import { Stack, StackProps, CfnOutput } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as cdk from "aws-cdk-lib";
import { STAGES } from "@genflowly/cdk-commons";
import { RESOURCE_NAMES } from "./constants";

export interface KmsStackProps extends cdk.StackProps {
    stage: STAGES;
}
export class KmsStack extends Stack {
    public readonly kmsKey: kms.Key;
    public readonly sealingKey: kms.Key;

    constructor(scope: Construct, id: string, props: KmsStackProps) {
        super(scope, id, props);

        this.kmsKey = new kms.Key(this, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-key`, {
            enableKeyRotation: true,
            alias: `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-vendor-api-key-encryption-key`,
            description: 'KMS key for encrypting user API keys stored in DynamoDB',
        });

        // Connector keys are sealed on the device that typed them: an app wraps a
        // one-off AES key with this key's public half, and only the retrieval server
        // opens it (kms:Decrypt). The proxy reads the public key and never decrypts.
        // KMS doesn't rotate asymmetric keys.
        this.sealingKey = new kms.Key(this, `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-sealing-key`, {
            keySpec: kms.KeySpec.RSA_4096,
            keyUsage: kms.KeyUsage.ENCRYPT_DECRYPT,
            alias: `${RESOURCE_NAMES.GEN_AI_PROXY_SERVICE}-${props.stage}-connector-key-sealing-key`,
            description: 'KMS key that seals connector keys on the device, opened only by the retrieval server',
        });

        new CfnOutput(this, 'KmsKeyArnOutput', {
            value: this.kmsKey.keyArn,
            exportName: 'KMSKeyArn',
        });

        new CfnOutput(this, 'SealingKmsKeyArnOutput', {
            value: this.sealingKey.keyArn,
            exportName: 'SealingKMSKeyArn',
        });
    }
}
