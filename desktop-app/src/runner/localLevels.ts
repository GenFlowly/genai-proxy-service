import { PERMISSION_LEVELS, PermissionLevel } from '../adapters/types';
import { JsonFile } from './jsonFile';

/**
 * The levels and MCP servers the person chose in the run dialog on this Mac, per folder (UA-689).
 * A level saved in the account (a chat's or a project's coding preference) is synced from the
 * cloud, so on its own it never lets a coding agent edit or run commands here: it runs without the
 * dialog only when the person chose at least that level for that chat or project in this folder on
 * this Mac. A run's MCP servers are only ever ones the person ticked here. The file is in the app's
 * profile and is never synced.
 */
export const LOCAL_LEVELS_FILE = 'coding-levels.json';

/** What the run dialog's "Remember this choice" keeps beyond the run. */
export type RememberedScope = 'chat' | 'project';

/** A choice kept for a chat or project: its level and the servers ticked (`kind:id`). A bare level is a choice with no servers. */
type Choice = PermissionLevel | { level: PermissionLevel; servers: string[] };

interface LevelsFile {
  version: 1;
  folders: Record<string, Record<string, Choice>>;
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

function levelOf(choice: Choice | undefined): PermissionLevel | null {
  const level = typeof choice === 'string' ? choice : choice && typeof choice === 'object' ? choice.level : null;
  return level && PERMISSION_LEVELS.includes(level) ? level : null;
}

/** The servers a choice ticked; null for a bare level, which was kept before servers were and so chose none of them. */
function serversOf(choice: Choice | undefined): string[] | null {
  return choice && typeof choice === 'object' && Array.isArray(choice.servers) ? choice.servers.filter((key): key is string => typeof key === 'string') : null;
}

/** What the person chose here for this folder: whether it covers a level, and which servers it ticked. */
export interface LocalLevelRecord {
  allows(folder: string, preference: PreferenceScope | null | undefined, level: PermissionLevel): boolean;
  /**
   * The servers (`kind:id`) the person ticked here for the job's chat or its project, in this
   * folder; null when no choice here covers servers (none kept, or only a bare level).
   */
  servers(folder: string, preference: PreferenceScope | null | undefined): string[] | null;
  remember(folder: string, scope: RememberedScope, id: string, level: PermissionLevel, servers: readonly string[]): void;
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

  private choices(folder: string, preference: PreferenceScope | null | undefined): Choice[] {
    const chosen = this.read()[folder];
    if (!chosen || typeof chosen !== 'object') return [];
    return [
      preference?.conversationId ? scopeKey('chat', preference.conversationId) : null,
      preference?.projectId ? scopeKey('project', preference.projectId) : null,
    ].filter((key): key is string => key !== null).map((key) => chosen[key]).filter((choice): choice is Choice => choice !== undefined);
  }

  /** A level the person chose at or above for the job's chat or its project, in this folder. */
  allows(folder: string, preference: PreferenceScope | null | undefined, level: PermissionLevel): boolean {
    return this.choices(folder, preference).some((choice) => {
      const kept = levelOf(choice);
      return kept !== null && rank(kept) >= rank(level);
    });
  }

  servers(folder: string, preference: PreferenceScope | null | undefined): string[] | null {
    const lists = this.choices(folder, preference).map(serversOf).filter((list): list is string[] => list !== null);
    return lists.length ? [...new Set(lists.flat())] : null;
  }

  remember(folder: string, scope: RememberedScope, id: string, level: PermissionLevel, servers: readonly string[]): void {
    const folders = this.read();
    folders[folder] = { ...(folders[folder] ?? {}), [scopeKey(scope, id)]: { level, servers: [...new Set(servers)] } };
    this.file.write({ version: 1, folders });
  }
}
