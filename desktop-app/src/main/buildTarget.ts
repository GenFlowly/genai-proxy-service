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

/**
 * The name the app runs under for a target: production's is the product name, the others add Dev
 * or Local. Its profile, logs folder and the Keychain item that locks its secrets are named after
 * it, so builds for different targets on one Mac share none of them.
 */
export function targetAppName(productName: string, target: BuildTarget): string {
  return target === 'production' ? productName : `${productName} ${target === 'development' ? 'Dev' : 'Local'}`;
}
