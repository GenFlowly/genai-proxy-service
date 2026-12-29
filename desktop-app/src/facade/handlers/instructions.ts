import type { BuildStore, Partition, StoredItem } from '../../store/buildStore';
import { emptyHandlers as hostEmptyHandlers } from '../empties';
import type { ServerGet } from '../forward';
import { blocksOf, InstructionBlock } from '../instructionRenderer';
import type { Handler } from '../types';
import {
  authorOf, canonical, comparableInstruction, contentOf, DraftRecord, fallbackName, hasParts, InstructionSnapshot, instructionSnapshotOf, Items,
  normalizedInstructionDraft,
} from './items';
import { bodyOf, isString, json, MESSAGES, MessageKey, refuse } from './replies';

/** How many conversations the usage answer lists (InstructionUsageService.MAX_CONVERSATIONS). */
export const MAX_USAGE_CONVERSATIONS = 50;

/** The instruction a turn runs with: its id, the version picked, and that version's rendered text. */
export interface PickedInstruction {
  id: string;
  name: string;
  version: string;
  text: string;
}

/** The rendered text in an instruction's row snapshot (InstructionResponse.instruction) or in a version record's snapshot. */
function renderedText(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const { instruction, snapshot } = value as { instruction?: unknown; snapshot?: unknown };
  if (typeof instruction === 'string') return instruction;
  return snapshot && typeof snapshot === 'object' && typeof (snapshot as { instruction?: unknown }).instruction === 'string'
    ? (snapshot as { instruction: string }).instruction
    : null;
}

/** The version a turn asks for, as the proxy reads it (`instructionVersion.toIntOrNull() ?: 1`). */
function versionOf(value: unknown): number {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  return /^-?\d+$/.test(text) ? Number.parseInt(text, 10) : 1;
}

/**
 * A turn refused before it starts: the stream's `done` frame with status error, which reads as the
 * proxy's ErrorResponse too, so the page's stream reader and its error reader both find the code.
 */
export function refuseTurn(status: number, key: MessageKey, params: Record<string, string> = {}): Response {
  const message = MESSAGES[key];
  const error = message.english.replace(/\{(\w+)\}/g, (hole, name: string) => params[name] ?? hole);
  const body = { t: 'done', status: 'error', m: error, c: message.code, p: params, error, code: message.code, params };
  return new Response(`${JSON.stringify(body)}\n`, { status, headers: { 'content-type': 'application/json' } });
}

/**
 * The instruction a turn picked, from the Build store (design rule 30): a local one or the
 * account's cached copy, at the version asked for, a blank version being v1 as on the server. The
 * latest version's text is the row's; an earlier one's is its version record's. Null when the
 * turn picked none; the refusal when the store has no such instruction, only its draft (version
 * 0, rule 37), or not that version.
 */
export function pickInstruction(store: BuildStore, partition: Partition, instructionId: unknown, instructionVersion: unknown): PickedInstruction | null | Response {
  if (typeof instructionId !== 'string' || !instructionId.trim()) return null;
  const item = store.instruction(partition, instructionId);
  if (!item || item.version < 1) return refuseTurn(404, 'INSTRUCTION_NOT_FOUND', { instructionId });
  const version = versionOf(instructionVersion);
  const text = version === item.version
    ? renderedText(item.snapshot)
    : renderedText(store.instructionVersions(partition, instructionId).find((v) => v.version === version)?.record);
  if (text === null) return refuseTurn(404, 'INSTRUCTION_VERSION_NOT_FOUND', { instructionId, version: String(version) });
  return { id: item.id, name: item.name, version: String(version), text };
}

/** Before any time a pull could carry: a row cached from one fetched version gives way to the account's own copy whenever sync brings it. */
const FETCHED_ROW_UPDATED_AT = '1970-01-01T00:00:00.000Z';

/**
 * An account instruction this Mac doesn't hold at that version, from the server while signed in
 * (GET /instruction/version, the route the website reads a pinned version by), kept in the store
 * so a later turn offline finds it: the row when the store has none, and the version under the
 * server's number when the row is the account's. Null when the server has no such version for the
 * account, or can't be reached.
 */
export async function fetchInstruction(server: ServerGet, store: BuildStore, partition: Partition, instructionId: string, instructionVersion: unknown): Promise<PickedInstruction | null> {
  const version = versionOf(instructionVersion);
  const response = await server(partition, `/v1/instruction/version?instructionId=${encodeURIComponent(instructionId)}&version=${version}`);
  if (!response || response.status !== 200) return null;
  let body: Record<string, unknown>;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = renderedText(body);
  if (text === null) return null;
  store.atomically(() => {
    const kept = store.raw('select origin from build_instructions where account_id = ? and id = ?', partition, instructionId)[0];
    if (!kept) {
      store.putInstruction(partition, {
        id: instructionId, snapshot: body, origin: 'account', version, pendingSync: false,
        updatedAt: typeof body.createdAt === 'string' && body.createdAt ? body.createdAt : FETCHED_ROW_UPDATED_AT,
      });
    }
    if (!kept || kept.origin === 'account') {
      store.keepInstructionVersion(partition, instructionId, version, {
        snapshot: { name: body.name ?? '', instruction: text, blocks: body.blocks ?? [{ type: 'text', text }] }, reason: 'IMPORTED', message: null, details: {}, authorId: '', authorName: null,
      });
    }
  });
  return { id: instructionId, name: typeof body.name === 'string' ? body.name : '', version: String(version), text };
}

/** GET /instructions/recent's default and largest page (GetRecentInstructionsActivity). */
const RECENT_DEFAULT = 3;
const RECENT_MAX = 20;

/**
 * The instruction routes answered on this Mac (UA-545, design rule 28), in the proxy's shapes: as
 * This Mac and a cached account every one of them, signed in the ones for an instruction the store
 * holds. GET /instruction/:instructionId/usage (UA-547) answers from the local usage rows, so the
 * Usage card works as This Mac and offline; signed in, the server answers, Chat included.
 */
export function instructionHandlers(store: BuildStore, items: Items = new Items(store)): Record<string, Handler> {
  /** The latest of each instruction with a version, newest first, as InstructionService.listInstructions gives them. */
  const latest = (partition: Partition, extras: (item: StoredItem) => Record<string, unknown> = () => ({})) =>
    store.instructions(partition).filter((item) => item.version >= 1)
      .map((item) => ({ item, response: items.instructionResponse(partition, item, extras(item)) }))
      .sort((a, b) => String(b.response.createdAt ?? b.item.updatedAt).localeCompare(String(a.response.createdAt ?? a.item.updatedAt)) || a.item.id.localeCompare(b.item.id));

  const draftInfo = (partition: Partition, id: string) => {
    const entry = store.instructionDraft(partition, id);
    const d = entry?.draft as DraftRecord<unknown> | undefined;
    return entry && d && typeof d.baseVersion === 'number' ? { baseVersion: d.baseVersion, updatedAt: entry.updatedAt, snapshot: d.snapshot } : null;
  };

  return {
    /**
     * POST /instruction: today's body plus `blocks`. An instruction this partition may edit gets
     * its next version (the same content commits nothing; one with part blocks needs `blocks`,
     * else 409 INSTRUCTION_HAS_PARTS); otherwise a new one, a copy of one it may only read.
     */
    'instructions.create': async (request) => {
      const body = await bodyOf(request);
      if (!body || (body.instruction !== undefined && !isString(body.instruction)) || (body.instructionName != null && !isString(body.instructionName))) {
        return refuse(400, 'INVALID_REQUEST_FORMAT');
      }
      let blocks: InstructionBlock[] | undefined;
      if (body.blocks !== undefined && body.blocks !== null) {
        const read = blocksOf(body.blocks);
        if (!read) return refuse(400, 'INVALID_REQUEST_FORMAT');
        blocks = read;
      }
      const text = isString(body.instruction) ? body.instruction : '';
      const name = isString(body.instructionName) ? body.instructionName : null;
      const existing = isString(body.existingInstructionId) && body.existingInstructionId ? body.existingInstructionId : null;
      const author = authorOf(request);
      const current = existing ? items.instruction(request.partition, existing) : null;
      if (current && current.version >= 1 && current.role !== 'VIEW') {
        const snapshot = normalizedInstructionDraft({ name: name ?? '', instruction: text, ...(blocks && { blocks }) });
        if (snapshot instanceof Response) return snapshot;
        const base = items.published(current);
        if (canonical(comparableInstruction(snapshot)) === canonical(comparableInstruction(base))) return json(items.instructionResponse(request.partition, current));
        if (!blocks && hasParts(base)) return refuse(409, 'INSTRUCTION_HAS_PARTS');
        const composed = items.compose(request.partition, contentOf(snapshot), base);
        if (composed instanceof Response) return composed;
        if (!composed.text.trim()) return refuse(400, 'INSTRUCTION_TEXT_BLANK');
        const written = store.atomically(() => items.writeInstruction(request.partition, {
          id: current.id, version: current.version + 1, name: name?.trim() || current.name || fallbackName(composed.text), composed, current, author, reason: 'COMMITTED',
        }));
        return json(items.instructionResponse(request.partition, written));
      }
      const composed = blocks ? items.compose(request.partition, blocks, null) : { blocks: [{ type: 'text' as const, text }], frozen: {}, text, newParts: [] };
      if (composed instanceof Response) return composed;
      if (blocks && !composed.text.trim()) return refuse(400, 'INSTRUCTION_TEXT_BLANK');
      const copied = current && current.version >= 1 ? current : null;
      const id = existing && !current ? existing : items.mintId();
      const written = store.atomically(() => items.writeInstruction(request.partition, {
        id, version: 1, name: name?.trim() || fallbackName(composed.text), composed, current: null, author,
        reason: copied ? 'FORKED' : 'CREATED', details: copied ? { forkedFrom: copied.id, forkedFromVersion: String(copied.version) } : {},
      }));
      return json(items.instructionResponse(request.partition, written));
    },

    /** POST /instruction/draft {name?, blocks?}: a new instruction, its author's draft alone (version 0) until its first commit (rule 37). */
    'instructions.draft': async (request) => {
      const body = (await bodyOf(request)) ?? {};
      const snapshot = normalizedInstructionDraft({ name: body.name ?? '', ...(body.blocks !== undefined && body.blocks !== null && { blocks: body.blocks }) });
      if (snapshot instanceof Response) return snapshot;
      const id = items.mintId();
      store.atomically(() => {
        store.putInstruction(request.partition, {
          id, name: snapshot.name, origin: 'local', role: 'OWNER', version: 0,
          snapshot: { id, version: 0, name: snapshot.name, instruction: '', role: 'OWNER', createdAt: null, blocks: [], parts: [], frozen: {} },
        });
        store.saveInstructionDraft(request.partition, id, { baseVersion: 0, rev: 1, snapshot, restoredFrom: null } satisfies DraftRecord<InstructionSnapshot>);
      });
      return json({ id });
    },

    /**
     * GET /instructions: the latest version of each, newest first, with this partition's use of it
     * and its draft; new ones that are only a draft first, as version 0. `all=true` answers every
     * version kept here instead, as the list did before it went latest-only.
     */
    'instructions.list': async (request) => {
      const partition = request.partition;
      if (request.query.get('all') === 'true') {
        const every = store.instructions(partition).filter((item) => item.version >= 1).sort((a, b) => a.id.localeCompare(b.id)).flatMap((item) =>
          items.instructionVersions(partition, item).sort((a, b) => b.version - a.version).map((v) => v.version === item.version
            ? items.instructionResponse(partition, item)
            : { ...items.versionResponse(partition, item, v.version)!, parts: [] }));
        return json({ instructions: every });
      }
      const usage = store.instructionUsageTotals(partition);
      const unpublished = store.instructions(partition).filter((item) => item.version < 1).flatMap((item) => {
        const draft = draftInfo(partition, item.id);
        const snapshot = draft && draft.baseVersion === 0 ? instructionSnapshotOf(draft.snapshot) : null;
        return draft && snapshot ? [{ updatedAt: draft.updatedAt, response: items.unpublishedResponse(partition, item, { snapshot, updatedAt: draft.updatedAt, baseVersion: 0 }) }] : [];
      }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((entry) => entry.response);
      const rows = latest(partition, (item) => {
        const draft = draftInfo(partition, item.id);
        return {
          usageCount: usage.get(item.id)?.count ?? 0,
          lastUsedAt: usage.get(item.id)?.lastUsedAt ?? null,
          draft: draft ? { baseVersion: draft.baseVersion, updatedAt: draft.updatedAt } : null,
        };
      }).map((entry) => entry.response);
      return json({ instructions: [...unpublished, ...rows] });
    },

    /** GET /instruction/version?instructionId=&version=: that version with its part boxes. */
    'instructions.version': async (request) => {
      const instructionId = request.query.get('instructionId');
      const version = Number(request.query.get('version') ?? '');
      if (!instructionId || !request.query.get('version') || !Number.isInteger(version)) return refuse(400, 'INSTRUCTION_ID_OR_VERSION_INVALID');
      const item = items.instruction(request.partition, instructionId);
      const response = item ? items.versionResponse(request.partition, item, version) : null;
      return response ? json(response) : refuse(404, 'INSTRUCTION_VERSION_NOT_FOUND');
    },

    /** DELETE /instruction/:instructionId: its creator's alone; one this Mac doesn't hold is already gone. */
    'instructions.delete': async (request, params) => {
      const item = items.instruction(request.partition, params.instructionId ?? '');
      if (item && item.role !== 'OWNER') return refuse(403, 'INSTRUCTION_DELETE_FORBIDDEN');
      if (item) store.deleteInstruction(request.partition, item.id);
      return json({ status: 'success' });
    },

    /** GET /instructions/templates: the starting points of a new instruction; this Mac ships none. */
    'instructions.templates': async () => json({ instructions: [] }),

    /** GET /instructions/recent?limit=: the most recently used, from the local usage rows (the Build composer's picker). */
    'instructions.recent': async (request) => {
      const asked = Number.parseInt(request.query.get('limit') ?? '', 10);
      const limit = Math.min(RECENT_MAX, Math.max(1, Number.isNaN(asked) ? RECENT_DEFAULT : asked));
      const instructions = store.recentInstructionIds(request.partition, limit).flatMap((id) => {
        const item = items.instruction(request.partition, id);
        return item && item.version >= 1 ? [{ ...items.instructionResponse(request.partition, item), parts: [] }] : [];
      });
      return json({ instructions });
    },

    'instructions.usage': async (request, params) => {
      const instructionId = params.instructionId ?? '';
      if (!store.instruction(request.partition, instructionId)) return refuse(404, 'INSTRUCTION_NOT_FOUND');
      const uses = store.instructionUses(request.partition, instructionId);
      const shown = uses.slice(0, MAX_USAGE_CONVERSATIONS);
      return json({
        usageCount: uses.length,
        lastUsedAt: uses[0]?.firstUsedAt ?? null,
        conversations: shown.map((use) => ({ conversationId: use.conversationId, title: use.title, firstUsedAt: use.firstUsedAt })),
        omitted: uses.length - shown.length,
      });
    },

    /** POST /onboard as This Mac or cached: the host's answer with this partition's instructions, so the page's first list is right. */
    'onboard.post': async (request, params) => {
      const host = await hostEmptyHandlers()['onboard.post'](request, params);
      const body = (await host.json()) as Record<string, unknown>;
      const customerInstructions = latest(request.partition).sort((a, b) => b.item.version - a.item.version).map((entry) => ({ ...entry.response, parts: [] }));
      return json({ ...body, customerInstructions });
    },
  };
}
