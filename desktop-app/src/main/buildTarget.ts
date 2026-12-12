import fs from 'fs';
import path from 'path';
import { BuildTarget, isBuildTarget } from './config';

export const BUILD_TARGET_FILE = 'build-target.json';

/**
 * The build's target, written next to the compiled code by `npm run package`. Without the file
 * an unpackaged app shows the local dev server and a packaged one shows production.
 */
export function readBuildTarget(distDir: string, isPackaged: boolean, readFile = fs.readFileSync): BuildTarget {
  const fallback: BuildTarget = isPackaged ? 'production' : 'local';
  try {
    const parsed = JSON.parse(readFile(path.join(distDir, BUILD_TARGET_FILE), 'utf8'));
    return isBuildTarget(parsed?.target) ? parsed.target : fallback;
  } catch {
    return fallback;
  }
}
