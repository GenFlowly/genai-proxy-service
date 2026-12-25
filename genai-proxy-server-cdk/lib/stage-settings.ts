import { Construct } from 'constructs';
import { STAGES } from '@genflowly/cdk-commons';

/** cdk.json context key holding each stage's settings, keyed by STAGES value. */
export const STAGE_SETTINGS_CONTEXT_KEY = 'genai-proxy-service:stages';

export interface StageSettings {
    /** Page origins that PUT/GET attachments through presigned URLs: the web app's and the Mac app's. */
    readonly attachmentsCorsOrigins?: string[];
    /** Buckets other CDK apps own whose object reads and writes the audit trail records. */
    readonly auditedExternalBuckets?: string[];
}

/** The stage's settings from the CDK context; empty when the app runs without cdk.json (unit tests). */
export function stageSettings(scope: Construct, stage: STAGES): StageSettings {
    const all = scope.node.tryGetContext(STAGE_SETTINGS_CONTEXT_KEY);
    return (all && all[stage]) || {};
}
