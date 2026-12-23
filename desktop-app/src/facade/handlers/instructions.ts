import type { BuildStore, Partition } from '../../store/buildStore';
import type { ServerGet } from '../forward';
import type { Handler } from '../types';
import { MESSAGES, MessageKey, json, refuse } from './replies';

/** How many conversations the usage answer lists (InstructionUsageService.MAX_CONVERSATIONS). */
export const MAX_USAGE_CONVERSATIONS = 50;

/** The instruction a turn runs with: its id, the version picked, and that version's rendered text. */
export interface PickedInstruction {
  id: string;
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
  return { id: item.id, version: String(version), text };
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
  const response = await server(`/v1/instruction/version?instructionId=${encodeURIComponent(instructionId)}&version=${version}`);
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
  return { id: instructionId, version: String(version), text };
}

/**
 * GET /instruction/:instructionId/usage (UA-547): the conversations of this partition the
 * instruction was used in, in the proxy's InstructionUsageResponse, so the Usage card works as
 * This Mac and offline; signed in, the server answers, Chat included. A deleted conversation's row
 * goes with it.
 */
export function instructionHandlers(store: BuildStore): Record<string, Handler> {
  return {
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
  };
}
