import type { AgentEvent } from '../adapters/types';

/** The coding tools whose data on this Mac can be imported. */
export const VENDORS = ['claude-code', 'codex', 'opencode', 'cursor'] as const;
export type Vendor = (typeof VENDORS)[number];

export const VENDOR_NAMES: Record<Vendor, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  cursor: 'Cursor',
};

export function isVendor(value: unknown): value is Vendor {
  return typeof value === 'string' && (VENDORS as readonly string[]).includes(value);
}

/** Who a conversation came from: a vendor's import, or a run made by Unbiase Code itself. */
export type ConversationVendor = Vendor | 'unbiase';

export function isConversationVendor(value: unknown): value is ConversationVendor {
  return value === 'unbiase' || isVendor(value);
}

/** What an import counts, per kind of data. */
export type DataKind = 'conversations' | 'notes' | 'instructions' | 'skills' | 'mcpServers';
export const DATA_KINDS: readonly DataKind[] = ['conversations', 'notes', 'instructions', 'skills', 'mcpServers'];
export type Counts = Record<DataKind, number>;

export const emptyCounts = (): Counts => ({ conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 0 });

export function addCounts(into: Counts, more: Partial<Counts>): Counts {
  for (const kind of DATA_KINDS) into[kind] += more[kind] ?? 0;
  return into;
}

/** A conversation as the index lists it. */
export interface ImportedConversation {
  /** `<vendor>:<vendor id>` */
  id: string;
  vendor: ConversationVendor;
  vendorId: string;
  /** The workspace record it belongs to, or OTHER_FOLDER_ID. */
  folderId: string;
  title: string;
  startedAt: string | null;
  endedAt: string | null;
  turns: number;
  model: string | null;
  /** The raw copy in the agent data folder, when the vendor kept one file per conversation. */
  rawPath: string | null;
  importedAt: string;
}

/** One thing said, by the person or the agent. */
export interface Turn {
  seq: number;
  role: 'user' | 'assistant';
  text: string;
  at: string | null;
}

/** One thing the agent did, in our events' shape, with when. */
export interface IndexedEvent {
  seq: number;
  at: string | null;
  event: AgentEvent;
}

/** A conversation ready for the index: its row, its turns and its events in order. */
export interface ConversationRecord {
  conversation: Omit<ImportedConversation, 'turns' | 'importedAt'>;
  turns: Omit<Turn, 'seq'>[];
  events: Omit<IndexedEvent, 'seq'>[];
}

/** An MCP server found in a vendor's config, proposed for Unbiase AI. Its env values stay in the store, never on a page. */
export interface McpProposal {
  /** `<vendor>:<name>` */
  id: string;
  vendor: Vendor;
  name: string;
  sourcePath: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** The connector or local server it became in Unbiase AI, once added. */
  adoptedAs?: string;
}

/** A proposal as a page sees it: the env's keys, never its values. */
export type McpProposalView = Omit<McpProposal, 'env' | 'headers'> & { envKeys: string[]; headerKeys: string[] };

export function proposalView(proposal: McpProposal): McpProposalView {
  const { env, headers, ...rest } = proposal;
  return { ...rest, envKeys: Object.keys(env ?? {}), headerKeys: Object.keys(headers ?? {}) };
}

export interface ImportError {
  path: string;
  code: string;
}

export interface ImportSummary {
  vendor: Vendor;
  startedAt: string;
  finishedAt: string;
  counts: Counts;
  /** Files already in the store, left alone. */
  skipped: number;
  errors: ImportError[];
  cancelled: boolean;
}

export interface ImportProgress {
  vendor: Vendor;
  phase: string;
  done: number;
  total: number;
  bytes: number;
}

/** What a vendor keeps on this Mac, before any import. */
export interface SourceInfo {
  vendor: Vendor;
  found: boolean;
  path: string;
  counts: Counts;
  /** Something the page should say about this source, such as data that can't be imported. */
  note?: string;
}

/** A note in the agent data folder, as a page lists it. */
export interface NoteInfo {
  path: string;
  name: string;
  description: string;
  source: string | null;
  modifiedAt: string;
  bytes: number;
}

/** The workspace record a page sees. */
export interface WorkspaceSummary {
  id: string;
  path: string | null;
  names: string[];
  counts: Counts;
  learnedNotes: number;
}
