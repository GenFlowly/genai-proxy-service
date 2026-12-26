import fs from 'fs';
import path from 'path';
import { COMMAND_DOMAINS, parseCommandDomains } from '../adapters/commandRules';
import { DEFAULT_ATTACHMENT_ORIGINS, parseAttachmentOrigins } from './appScheme';
import { BuildTarget, isBuildTarget } from './config';

export const BUILD_TARGET_FILE = 'build-target.json';

/**
 * The build's target, written next to the compiled code by `npm run package`. Without the file
 * an unpackaged app shows the local dev server and a packaged one shows production. An unpackaged
 * app also takes GENFLOWLY_BUILD_TARGET, so `npm run start:prod` runs against production without
 * a package step; a packaged app never reads it.
 */
export function readBuildTarget(distDir: string, isPackaged: boolean, readFile = fs.readFileSync, env: Record<string, string | undefined> = process.env): BuildTarget {
  const fallback: BuildTarget = isPackaged ? 'production' : 'local';
  if (!isPackaged && isBuildTarget(env.GENFLOWLY_BUILD_TARGET)) return env.GENFLOWLY_BUILD_TARGET;
  try {
    const parsed = JSON.parse(readFile(path.join(distDir, BUILD_TARGET_FILE), 'utf8'));
    return isBuildTarget(parsed?.target) ? parsed.target : fallback;
  } catch {
    return fallback;
  }
}

/** What each target adds to the product name; production is the product name alone. */
const NAME_SUFFIX: Record<BuildTarget, string> = { production: '', development: 'Dev', local: 'Local', 'prod-local': 'Prod' };

/**
 * The name the app runs under for a target: production's is the product name, the others add Dev,
 * Local or Prod. Its profile, logs folder and the Keychain item that locks its secrets are named
 * after it, so builds for different targets on one Mac share none of them.
 */
export function targetAppName(productName: string, target: BuildTarget): string {
  return NAME_SUFFIX[target] ? `${productName} ${NAME_SUFFIX[target]}` : productName;
}

/**
 * The Mac project's Sentry DSN (UA-627): written into build-target.json by `npm run package` from
 * GENFLOWLY_SENTRY_DSN, so a release carries the one its workflow was given. An unpackaged app takes
 * GENFLOWLY_SENTRY_DSN from the environment. None means crash reports never start.
 */
export function readSentryDsn(distDir: string, isPackaged: boolean, readFile = fs.readFileSync, env: Record<string, string | undefined> = process.env): string | null {
  if (!isPackaged && env.GENFLOWLY_SENTRY_DSN) return env.GENFLOWLY_SENTRY_DSN;
  try {
    const parsed = JSON.parse(readFile(path.join(distDir, BUILD_TARGET_FILE), 'utf8'));
    return typeof parsed?.sentryDsn === 'string' && parsed.sentryDsn ? parsed.sentryDsn : null;
  } catch {
    return null;
  }
}

/**
 * Where a coding agent's commands may connect (UA-689): the deployment's list, written into
 * build-target.json by `npm run package` from GENFLOWLY_COMMAND_DOMAINS (which refuses a list it
 * can't read). An unpackaged app takes GENFLOWLY_COMMAND_DOMAINS from the environment. Without one,
 * COMMAND_DOMAINS.
 */
export function readCommandDomains(distDir: string, isPackaged: boolean, readFile = fs.readFileSync, env: Record<string, string | undefined> = process.env): readonly string[] {
  if (!isPackaged) {
    const fromEnv = parseCommandDomains(env.GENFLOWLY_COMMAND_DOMAINS);
    if (fromEnv) return fromEnv;
  }
  try {
    const parsed = JSON.parse(readFile(path.join(distDir, BUILD_TARGET_FILE), 'utf8'));
    return parseCommandDomains(parsed?.commandDomains) ?? COMMAND_DOMAINS;
  } catch {
    return COMMAND_DOMAINS;
  }
}

/**
 * Where the bundled page may send an attachment's bytes besides the scheme (connect-src): the
 * deployment's attachments bucket host, written into build-target.json by `npm run package` from
 * GENFLOWLY_ATTACHMENT_UPLOAD_ORIGINS (which refuses a list it can't read), as the web build's
 * ATTACHMENT_UPLOAD_ORIGINS names it. An unpackaged app takes the variable from the environment.
 * Without one, DEFAULT_ATTACHMENT_ORIGINS.
 */
export function readAttachmentOrigins(distDir: string, isPackaged: boolean, readFile = fs.readFileSync, env: Record<string, string | undefined> = process.env): readonly string[] {
  if (!isPackaged) {
    const fromEnv = parseAttachmentOrigins(env.GENFLOWLY_ATTACHMENT_UPLOAD_ORIGINS);
    if (fromEnv) return fromEnv;
  }
  try {
    const parsed = JSON.parse(readFile(path.join(distDir, BUILD_TARGET_FILE), 'utf8'));
    return parseAttachmentOrigins(parsed?.attachmentUploadOrigins) ?? DEFAULT_ATTACHMENT_ORIGINS;
  } catch {
    return DEFAULT_ATTACHMENT_ORIGINS;
  }
}
