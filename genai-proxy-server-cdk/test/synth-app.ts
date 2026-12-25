import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const APP_DIR = path.join(__dirname, '..');

/** The STAGE values the deploy workflows synthesize bin/cdk.ts with. */
export const DEPLOYED_STAGES = ['development', 'production'] as const;

export interface CfnResource {
  Type: string;
  Properties?: any;
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
}

export interface SynthesizedStack {
  id: string;
  template: { Resources?: Record<string, CfnResource> };
  /** Error annotations (cdk-nag findings among them) by construct path. */
  errors: { path: string; message: string }[];
}

function readJson(file: string): any {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

const synthesized = new Map<string, SynthesizedStack[]>();

/**
 * bin/cdk.ts synthesized for one STAGE in a child process, with cdk.json's and cdk.context.json's context
 * passed the way the CDK CLI passes it, so feature flags and stage settings match a deploy.
 */
export function synthApp(stage: string): SynthesizedStack[] {
  const cached = synthesized.get(stage);
  if (cached) return cached;
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), `genai-proxy-cdk-${stage}-`));
  try {
    const context = { ...readJson(path.join(APP_DIR, 'cdk.json')).context, ...readJson(path.join(APP_DIR, 'cdk.context.json')) };
    execFileSync(process.execPath, ['--require', 'ts-node/register', path.join(APP_DIR, 'bin', 'cdk.ts')], {
      cwd: APP_DIR,
      env: { ...process.env, STAGE: stage, CDK_OUTDIR: outdir, CDK_CONTEXT_JSON: JSON.stringify(context) },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const manifest = readJson(path.join(outdir, 'manifest.json'));
    const stacks = Object.entries<any>(manifest.artifacts ?? {})
      .filter(([, artifact]) => artifact.type === 'aws:cloudformation:stack')
      .map(([id, artifact]) => ({
        id,
        template: readJson(path.join(outdir, artifact.properties.templateFile)),
        errors: Object.entries<any[]>(artifact.metadata ?? {}).flatMap(([constructPath, entries]) =>
          entries
            .filter((entry) => entry.type === 'aws:cdk:error')
            .map((entry) => ({ path: constructPath, message: String(entry.data) }))
        ),
      }));
    synthesized.set(stage, stacks);
    return stacks;
  } finally {
    fs.rmSync(outdir, { recursive: true, force: true });
  }
}

/** Every resource of the given CloudFormation type across the app's stacks, keyed `<stack>/<logical id>`. */
export function resourcesOfType(stacks: SynthesizedStack[], type: string): [string, CfnResource][] {
  return stacks.flatMap((stack) =>
    Object.entries(stack.template.Resources ?? {})
      .filter(([, resource]) => resource.Type === type)
      .map(([logicalId, resource]) => [`${stack.id}/${logicalId}`, resource] as [string, CfnResource])
  );
}
