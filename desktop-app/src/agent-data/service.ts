import type { LogFields } from '../runner/log';
import type { AgentDataResult, EngineSearch, SearchMode } from '../engine/search';
import { buildHandoff, HandoffBox } from './handoff';
import type { ImportJob, ImportStatus } from './importJob';
import type { Importer } from './importers/types';
import { addCounts, Counts, emptyCounts, ImportedConversation, IndexedEvent, isVendor, McpProposalView, NoteInfo, proposalView, SourceInfo, Turn, Vendor, VENDOR_NAMES, VENDORS, WorkspaceSummary } from './model';
import { ConversationPage, ConversationQuery, MAX_PAGE, MAX_WINDOW } from './historyIndex';
import type { VendorHomes } from './paths';
import { planRemoveOriginals, RemovalPlan, RemovalResult, removeOriginals, StalePlan } from './removeOriginals';
import type { AgentDataStore, RecallSetting } from './store';
import type { TerminalSwitch, TerminalSwitchState } from './terminalSwitch';
import type { AgentDataWatcher } from './watcher';

/** A source as the Settings page lists it: what is there, and what was imported already. */
export interface SourceView extends SourceInfo {
  name: string;
  lastImportAt: string | null;
  imported: Counts;
}

export interface AgentDataSummary {
  root: string;
  workspaces: WorkspaceSummary[];
  totals: Counts;
}

export interface ConversationDetail {
  conversation: ImportedConversation;
  turns: Turn[];
  events: IndexedEvent[];
  turnCount: number;
  eventCount: number;
}

/** A connector or local server the account already has, to tell which proposals are already in. */
export interface ExistingServer {
  kind: 'connector' | 'local';
  id: string;
  name: string;
  command?: string;
  args?: string[];
  url?: string;
}

/** The local search, for the Imported conversations page's query (UA-473): hybrid over the imported turns. */
export interface ConversationSearch {
  query: EngineSearch['query'];
}

/** The conversations page with how the query was answered: by meaning once the filtered set has its vectors, else by words. */
export interface SearchedConversationPage extends ConversationPage {
  mode?: SearchMode;
}

export interface AgentDataServiceDeps {
  store: AgentDataStore;
  job: ImportJob;
  importers: Partial<Record<Vendor, Importer>>;
  homes: () => VendorHomes;
  /** Shows the folder in Finder. */
  reveal: (folder: string) => void;
  /** Moves a file or folder to the Trash. */
  trash: (target: string) => Promise<void>;
  existingServers: () => Promise<ExistingServer[]>;
  /** Stores a local server's secret on this Mac (the Keychain-backed store). */
  setSecret: (serverId: string, name: string, value: string) => Promise<void>;
  terminalSwitch: TerminalSwitch;
  watcher: AgentDataWatcher;
  /** Opens one of the web app's pages in the window, in place when it shows the web app. */
  openPage: (path: string) => void;
  /** With it, a query over the conversations is hybrid; without it, the history index's words alone. */
  search?: ConversationSearch;
  log: (event: string, fields?: LogFields) => void;
}

export class ImportRunning extends Error {
  constructor() {
    super('An import is running.');
  }
}

/** The chunks taken per fusion side for a conversation query, the same as the hybrid search's. */
const SEARCH_CANDIDATES = 50;

const COMING_SOON: Partial<Record<Vendor, string>> = {
  cursor: 'Importing from Cursor is coming soon. Its Memories and user rules live on Cursor’s servers and can’t be imported.',
};

/**
 * What the Settings pages ask about the agent data folder, in their shapes: the sources on this Mac,
 * the import, the folder's contents and the imported conversations. Everything here is read from
 * the store or handed to the import job; nothing secret comes back.
 */
export class AgentDataService {
  private readonly plans = new Map<string, RemovalPlan>();
  private readonly handoffs = new HandoffBox();

  constructor(private readonly deps: AgentDataServiceDeps) {}

  async sources(): Promise<SourceView[]> {
    const homes = this.deps.homes();
    const { sources } = this.deps.store.read();
    const out: SourceView[] = [];
    for (const vendor of VENDORS) {
      const importer = this.deps.importers[vendor];
      let info: SourceInfo;
      try {
        info = importer ? await importer.detect(homes) : { vendor, found: false, path: this.pathOf(vendor, homes), counts: emptyCounts() };
      } catch (error) {
        this.deps.log('source detect failed', { vendor, message: (error as Error).message });
        info = { vendor, found: false, path: this.pathOf(vendor, homes), counts: emptyCounts() };
      }
      const note = info.note ?? COMING_SOON[vendor];
      out.push({ ...info, ...(note && { note }), name: VENDOR_NAMES[vendor], lastImportAt: sources[vendor]?.lastImportAt ?? null, imported: this.deps.store.index.countsOf(vendor) });
    }
    return out;
  }

  private pathOf(vendor: Vendor, homes: VendorHomes): string {
    return { 'claude-code': homes.claudeCode, codex: homes.codex, opencode: homes.opencodeData, cursor: homes.cursor }[vendor];
  }

  /** Starts importing these vendors; the ones with no importer are left out. The import runs on; status() says how. */
  startImport(vendors: Vendor[]): Vendor[] {
    const accepted = [...new Set(vendors.filter((v) => isVendor(v) && this.deps.importers[v]))];
    if (accepted.length) void this.deps.job.start(accepted).catch((error) => this.deps.log('import job error', { message: (error as Error).message }));
    return accepted;
  }

  cancelImport(): Promise<void> {
    return this.deps.job.cancel();
  }

  status(): ImportStatus {
    return this.deps.job.status();
  }

  summary(): AgentDataSummary {
    const { store } = this.deps;
    const byFolder = store.index.countsByFolder();
    const workspaces = [...store.workspaces().map((record) => store.summarize(record, byFolder)), store.summarize(store.global, byFolder)]
      .sort((a, b) => (a.path ?? '~').localeCompare(b.path ?? '~'));
    const totals = emptyCounts();
    for (const workspace of workspaces) addCounts(totals, workspace.counts);
    totals.mcpServers = store.proposals().length;
    return { root: store.paths.root, workspaces, totals };
  }

  /**
   * The conversations of a folder or vendor, or, with a query, the ones that match it: by words and
   * by meaning over their turns when the search service is here (the conversations its hybrid finds,
   * best first, then any the history index's words find that it did not), else by words alone.
   */
  async conversations(query: ConversationQuery): Promise<SearchedConversationPage> {
    const { index } = this.deps.store;
    const text = query.query?.trim();
    if (!text || !this.deps.search) return index.listConversations(query);
    let result: AgentDataResult;
    try {
      result = await this.deps.search.query(text, { kinds: ['turn'], ...(query.folderId && { workspaceIds: [query.folderId] }), limit: 2 * SEARCH_CANDIDATES });
    } catch (error) {
      this.deps.log('conversation search failed', { message: (error as Error).message || String(error) });
      return index.listConversations(query);
    }
    const ids: string[] = [];
    for (const hit of result.hits) if ((!query.vendor || hit.vendor === query.vendor) && !ids.includes(hit.sourceId)) ids.push(hit.sourceId);
    for (const item of index.listConversations({ ...query, offset: 0, limit: MAX_PAGE }).items) if (!ids.includes(item.id)) ids.push(item.id);
    const items = ids.map((id) => index.conversation(id)).filter((c): c is ImportedConversation => !!c);
    const offset = Math.max(0, query.offset ?? 0);
    const limit = Math.max(1, Math.min(MAX_PAGE, query.limit ?? 50));
    return { items: items.slice(offset, offset + limit), total: items.length, mode: result.mode };
  }

  conversation(id: string, window: { from?: number; to?: number } = {}): ConversationDetail | null {
    const { index } = this.deps.store;
    const conversation = index.conversation(id);
    if (!conversation) return null;
    const from = Math.max(1, window.from ?? 1);
    const to = Math.max(from, window.to ?? from + 199);
    return { conversation, turns: index.turns(id, from, to), events: index.events(id, from, to), turnCount: conversation.turns, eventCount: index.eventCount(id) };
  }

  /** The proposals, each marked with the server it already is in Unbiase AI, by adoption or by a matching name, command or URL. */
  async proposals(): Promise<McpProposalView[]> {
    let existing: ExistingServer[] = [];
    try {
      existing = await this.deps.existingServers();
    } catch (error) {
      this.deps.log('existing servers unavailable', { message: (error as Error).message });
    }
    const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
    return this.deps.store.proposals().map((proposal) => {
      const view = proposalView(proposal);
      if (view.adoptedAs) return view;
      const match = existing.find((server) =>
        same(server.name, proposal.name)
        || (proposal.command && same(server.command, proposal.command) && JSON.stringify(server.args ?? []) === JSON.stringify(proposal.args ?? []))
        || (proposal.url && same(server.url, proposal.url)));
      return match ? { ...view, adoptedAs: match.id } : view;
    });
  }

  folderNotes(folderId: string): { memory: NoteInfo[]; instructions: NoteInfo[]; learned: NoteInfo[] } | null {
    const { store } = this.deps;
    const record = folderId === 'global' ? store.global : store.workspaces().find((w) => w.id === folderId);
    if (!record) return null;
    return { memory: store.listNotes(store.notesDir(record, 'memory')), instructions: store.listNotes(store.notesDir(record, 'instructions')), learned: store.listNotes(store.notesDir(record, 'learned')) };
  }

  deleteNote(file: string): boolean {
    const deleted = this.deps.store.deleteNote(file);
    if (deleted) this.deps.log('note deleted');
    return deleted;
  }

  reveal(): void {
    this.deps.reveal(this.deps.store.paths.root);
  }

  removeImported(vendor: Vendor): { files: number; conversations: number } {
    if (this.deps.job.active) throw new ImportRunning();
    const result = this.deps.store.removeImported(vendor);
    this.deps.log('imported data removed', { vendor, ...result });
    return result;
  }

  /**
   * Builds a handoff from an imported conversation and opens Build with it: the page takes the text
   * from takeHandoff and puts it in the composer, where the person reads it before sending.
   */
  continueInBuild(id: string): void {
    const { index } = this.deps.store;
    const conversation = index.conversation(id);
    if (!conversation) throw new Error('Not a conversation in the agent data folder.');
    const record = this.deps.store.workspaces().find((w) => w.id === conversation.folderId);
    const vendorName = conversation.vendor === 'unbiase' ? 'Unbiase Code' : VENDOR_NAMES[conversation.vendor];
    const turns = conversation.turns > MAX_WINDOW ? index.turns(id, conversation.turns - MAX_WINDOW + 1, conversation.turns) : index.turns(id, 1, Math.max(1, conversation.turns));
    const eventCount = index.eventCount(id);
    const events = eventCount > MAX_WINDOW ? index.events(id, eventCount - MAX_WINDOW + 1, eventCount) : index.events(id, 1, Math.max(1, eventCount));
    const text = buildHandoff({ conversation, vendorName, folderPath: record?.path ?? null, turns, events });
    const token = this.handoffs.put(text);
    this.deps.log('handoff built', { conversation: id, characters: text.length });
    this.deps.openPage(`/build?handoff=${encodeURIComponent(token)}`);
  }

  takeHandoff(token: string): string | null {
    return this.handoffs.take(token);
  }

  /** Puts a proposal's env values in the Keychain as the local server's secrets; the values never go through a page. */
  async adoptProposalSecrets(proposalId: string, serverId: string): Promise<{ stored: number }> {
    const proposal = this.deps.store.proposals().find((p) => p.id === proposalId);
    if (!proposal) throw new Error('Not a proposal in the agent data folder.');
    let stored = 0;
    for (const [name, value] of Object.entries(proposal.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) || !value) continue;
      await this.deps.setSecret(serverId, name, value);
      stored++;
    }
    this.deps.store.adoptProposal(proposalId, serverId);
    this.deps.log('proposal adopted', { proposal: proposalId, server: serverId, secrets: stored });
    return { stored };
  }

  /** Review each run for learnings (UA-404): a Mac-side switch, as the runs and their usage are this Mac's. */
  reviewRuns(): boolean {
    return this.deps.store.reviewRuns();
  }

  setReviewRuns(on: boolean): boolean {
    const state = this.deps.store.setReviewRuns(on);
    this.deps.log('review runs', { on });
    return state;
  }

  /** Let runs search past work with the recall tools (UA-477): a folder's switch, or with null the global default. */
  recallSetting(folder: string | null): RecallSetting {
    return this.deps.store.recallSetting(folder);
  }

  setRecallSetting(folder: string | null, on: boolean | null): RecallSetting {
    const state = this.deps.store.setRecallSetting(folder, on);
    this.deps.log('recall setting', { scope: folder === null ? 'default' : 'folder', on: on === null ? 'default' : on });
    return state;
  }

  terminalSwitch(): TerminalSwitchState {
    return this.deps.terminalSwitch.state();
  }

  /** Turns the Terminal switch on or off; on, the watcher follows the vendor copies. */
  async setTerminalSwitch(on: boolean): Promise<TerminalSwitchState> {
    const state = on ? await this.deps.terminalSwitch.turnOn() : await this.deps.terminalSwitch.turnOff();
    if (on) this.deps.watcher.start();
    else this.deps.watcher.stop();
    this.deps.log('terminal switch', { on });
    return state;
  }

  addTerminalSwitchToShell(): TerminalSwitchState {
    this.deps.log('terminal switch added to shell');
    return this.deps.terminalSwitch.addToShell();
  }

  removeTerminalSwitchFromShell(): TerminalSwitchState {
    this.deps.log('terminal switch removed from shell');
    return this.deps.terminalSwitch.removeFromShell();
  }

  /** Goes up whenever the folder changes behind the pages' back: a live import ended. */
  version(): number {
    return this.deps.watcher.version;
  }

  /** What Remove the originals would do for a vendor now; the plan is kept for removeOriginals. */
  planRemoveOriginals(vendor: Vendor): RemovalPlan {
    if (this.deps.job.active) throw new ImportRunning();
    const plan = planRemoveOriginals(this.deps.store, vendor);
    this.plans.set(plan.id, plan);
    for (const [id, kept] of this.plans) if (Date.now() - new Date(kept.madeAt).getTime() > 60 * 60 * 1000) this.plans.delete(id);
    return plan;
  }

  /** A plan planRemoveOriginals made and kept, for the confirmation that says what it moves (UA-719); null when there is none. */
  removalPlan(planId: string): RemovalPlan | null {
    return this.plans.get(planId) ?? null;
  }

  /** Does a plan made by planRemoveOriginals: to the Trash, each file checked again first. */
  async removeOriginals(vendor: Vendor, planId: string): Promise<RemovalResult> {
    if (this.deps.job.active) throw new ImportRunning();
    const plan = this.plans.get(planId);
    if (!plan || plan.vendor !== vendor) throw new StalePlan();
    this.plans.delete(planId);
    const result = await removeOriginals(this.deps.store, plan, this.deps.trash);
    this.deps.log('originals removed', { vendor, trashed: result.trashed, bytes: result.bytes, failed: result.failed.length });
    return result;
  }
}
