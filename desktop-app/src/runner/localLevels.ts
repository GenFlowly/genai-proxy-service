import { PERMISSION_LEVELS, PermissionLevel } from '../adapters/types';
import { JsonFile } from './jsonFile';

/**
 * The levels the person chose in the run dialog on this Mac, per folder (UA-689). A level saved in
 * the account (a chat's or a project's coding preference) is synced from the cloud, so on its own
 * it never lets a coding agent edit or run commands here: it runs without the dialog only when the
 * person chose at least that level for that chat or project in this folder on this Mac. The file
 * is in the app's profile and is never synced.
 */
export const LOCAL_LEVELS_FILE = 'coding-levels.json';

/** What the run dialog's "Remember this choice" keeps beyond the run. */
export type RememberedScope = 'chat' | 'project';

interface LevelsFile {
  version: 1;
  folders: Record<string, Record<string, PermissionLevel>>;
}

/** The chat and project a job's preference is for. */
export interface PreferenceScope {
  conversationId?: string | null;
  projectId?: string | null;
}

export function scopeKey(scope: RememberedScope, id: string): string {
  return `${scope}:${id}`;
}

const rank = (level: PermissionLevel): number => PERMISSION_LEVELS.indexOf(level);

/** Whether the person may be skipped: what they chose here for this folder covers the level. */
export interface LocalLevelRecord {
  allows(folder: string, preference: PreferenceScope | null | undefined, level: PermissionLevel): boolean;
  remember(folder: string, scope: RememberedScope, id: string, level: PermissionLevel): void;
}

export class LocalLevels implements LocalLevelRecord {
  private readonly file: JsonFile<LevelsFile>;

  constructor(filePath: string) {
    this.file = new JsonFile<LevelsFile>(filePath, () => ({ version: 1, folders: {} }));
  }

  private read(): LevelsFile['folders'] {
    const value = this.file.read() as Partial<LevelsFile> | null;
    return value && typeof value === 'object' && value.version === 1 && value.folders && typeof value.folders === 'object' ? value.folders : {};
  }

  /** A level the person chose at or above for the job's chat or its project, in this folder. */
  allows(folder: string, preference: PreferenceScope | null | undefined, level: PermissionLevel): boolean {
    const chosen = this.read()[folder];
    if (!chosen || typeof chosen !== 'object') return false;
    const keys = [
      preference?.conversationId ? scopeKey('chat', preference.conversationId) : null,
      preference?.projectId ? scopeKey('project', preference.projectId) : null,
    ].filter((key): key is string => key !== null);
    return keys.some((key) => {
      const kept = chosen[key];
      return PERMISSION_LEVELS.includes(kept) && rank(kept) >= rank(level);
    });
  }

  remember(folder: string, scope: RememberedScope, id: string, level: PermissionLevel): void {
    const folders = this.read();
    folders[folder] = { ...(folders[folder] ?? {}), [scopeKey(scope, id)]: level };
    this.file.write({ version: 1, folders });
  }
}
