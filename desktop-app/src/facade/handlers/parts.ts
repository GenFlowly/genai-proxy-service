import type { BuildStore, Partition, StoredItem } from '../../store/buildStore';
import type { Handler } from '../types';
import { forward } from './agentNeeds';
import { authorOf, DraftRecord, Items, normalizedPartDraft, PartSnapshot, partSnapshotOf, validatedPart } from './items';
import { bodyOf, isString, json, noContent, refuse } from './replies';

/** GET /parts's page: 50 by default, 200 at most (PartService.DEFAULT_PAGE, MAX_PAGE). */
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;
const SCOPES = ['mine', 'shared', 'library', 'all'];

/**
 * The part routes answered on this Mac (UA-545, design rules 28 and 29), in the proxy's shapes
 * (PartActivity): as This Mac and a cached account, and signed in for a part the store holds.
 * Only this partition's own parts are listed here; the people it is shared with and the Library
 * are the server's, so those lists are forwarded.
 */
export function partHandlers(store: BuildStore, items: Items = new Items(store)): Record<string, Handler> {
  const notFound = (id: string) => refuse(404, 'PART_NOT_FOUND', { name: id });

  const draftEntry = (partition: Partition, id: string): (DraftRecord<PartSnapshot> & { updatedAt: string }) | null => {
    const entry = store.partDraft(partition, id);
    const d = entry?.draft as DraftRecord<unknown> | undefined;
    const snapshot = d ? partSnapshotOf(d.snapshot) : null;
    return entry && d && snapshot && typeof d.baseVersion === 'number' && typeof d.rev === 'number'
      ? { baseVersion: d.baseVersion, rev: d.rev, snapshot, restoredFrom: typeof d.restoredFrom === 'number' ? d.restoredFrom : null, updatedAt: entry.updatedAt }
      : null;
  };

  /** A new part that is only its draft, as version 0 of what the draft holds (PartService.unpublished). */
  const unpublished = (partition: Partition, part: StoredItem, draft: DraftRecord<PartSnapshot> & { updatedAt: string }) => ({
    id: part.id, version: 0, name: draft.snapshot.name, text: draft.snapshot.text, role: 'OWNER', creatorId: partition, creatorName: null,
    visibility: 'private', createdAt: null, updatedAt: draft.updatedAt, draft: { baseVersion: draft.baseVersion, updatedAt: draft.updatedAt },
  });

  return {
    /** POST /part {name, text, fromInstructionId?}: v1 of a new part, private. */
    'parts.create': async (request) => {
      const body = await bodyOf(request);
      if (!body || !isString(body.name) || !isString(body.text) || (body.fromInstructionId != null && !isString(body.fromInstructionId))) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const part = validatedPart(body.name, body.text);
      if (part instanceof Response) return part;
      const author = authorOf(request);
      const id = items.mintId();
      const written = store.atomically(() => items.writePart(request.partition, {
        id, version: 1, snapshot: part, current: null,
        record: { reason: 'CREATED', message: null, details: isString(body.fromInstructionId) ? { fromInstruction: body.fromInstructionId } : {}, authorId: author.id, authorName: author.name },
      }));
      return json(items.partResponse(written));
    },

    /** POST /part/draft {name?, text?}: a new part, its author's draft alone (version 0) until its first commit (rule 37). */
    'parts.draft': async (request) => {
      const body = (await bodyOf(request)) ?? {};
      const snapshot = normalizedPartDraft({ name: body.name ?? '', text: body.text ?? '' });
      if (snapshot instanceof Response) return snapshot;
      const id = items.mintId();
      store.atomically(() => {
        store.putPart(request.partition, {
          id, name: snapshot.name, origin: 'local', role: 'OWNER', version: 0,
          snapshot: { id, version: 0, name: snapshot.name, text: snapshot.text, role: 'OWNER', creatorId: request.partition, creatorName: null, visibility: 'private', createdAt: null, updatedAt: null },
        });
        store.savePartDraft(request.partition, id, { baseVersion: 0, rev: 1, snapshot, restoredFrom: null } satisfies DraftRecord<PartSnapshot>);
      });
      return json({ id });
    },

    /** GET /parts?scope=mine&cursor=&limit=: this partition's own parts, newest first, its new ones that are only a draft included. */
    'parts.list': async (request) => {
      const raw = request.query.get('scope');
      const scope = raw && raw.trim() ? raw.trim().toLowerCase() : 'mine';
      if (!SCOPES.includes(scope)) return refuse(400, 'PART_SCOPE_UNKNOWN', { scope: raw ?? '' });
      if (scope !== 'mine') return forward();
      const cursor = request.query.get('cursor');
      const start = cursor === null || cursor === '' ? 0 : /^\d+$/.test(cursor) ? Number(cursor) : NaN;
      if (Number.isNaN(start)) return refuse(400, 'INVALID_REQUEST');
      const asked = Number.parseInt(request.query.get('limit') ?? '', 10);
      const size = Math.min(MAX_PAGE, Math.max(1, Number.isNaN(asked) ? DEFAULT_PAGE : asked));
      const listed = store.parts(request.partition).filter((part) => part.role === 'OWNER').flatMap((part) => {
        const draft = draftEntry(request.partition, part.id);
        if (part.version < 1) return draft && draft.baseVersion === 0 ? [unpublished(request.partition, part, draft)] : [];
        return [items.partResponse(part, { draft: draft ? { baseVersion: draft.baseVersion, updatedAt: draft.updatedAt } : null })];
      }).sort((a, b) => String(b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.updatedAt ?? a.createdAt ?? '')) || String(a.id).localeCompare(String(b.id)));
      return json({ parts: listed.slice(start, start + size), nextCursor: start + size < listed.length ? String(start + size) : null });
    },

    /** GET /parts/:partId: its latest version. */
    'parts.get': async (request, params) => {
      const part = items.part(request.partition, params.partId ?? '');
      return part ? json(items.partResponse(part)) : notFound(params.partId ?? '');
    },

    /** GET /parts/:partId/version?version=: one version this Mac holds. */
    'parts.version': async (request, params) => {
      const raw = request.query.get('version');
      const version = raw !== null && /^-?\d+$/.test(raw.trim()) ? Number(raw.trim()) : null;
      if (version === null) return refuse(400, 'MISSING_PARAMETER', { name: 'version' });
      const part = items.part(request.partition, params.partId ?? '');
      const at = part ? items.partVersion(request.partition, part, version) : null;
      if (!part || !at) return notFound(params.partId ?? '');
      const record = items.partVersions(request.partition, part).find((v) => v.version === version);
      return json({ ...items.partResponse(part), version, name: at.name, text: at.text, ...(record && version !== part.version && { createdAt: record.createdAt, updatedAt: record.createdAt }) });
    },

    /** GET /parts/:partId/followers: the instructions here that place it, and how. */
    'parts.followers': async (request, params) => {
      const part = items.part(request.partition, params.partId ?? '');
      if (!part) return notFound(params.partId ?? '');
      const followers = store.followersOf(request.partition, part.id).map((f) => ({ instructionId: f.instructionId, name: f.name, mode: f.mode, pinnedVersion: f.pinnedVersion }));
      return json({ followers, hidden: 0, failed: [] });
    },

    /**
     * DELETE /parts/:partId?freezeOwn=: only its creator may. While instructions place it, 409
     * PART_IN_USE (the names, the count, how many can't be edited here), unless `freezeOwn` and
     * every one can be: each then gets a version with the box turned into its text (PART_REMOVED).
     */
    'parts.delete': async (request, params) => {
      const id = params.partId ?? '';
      const part = store.part(request.partition, id);
      if (!part) return notFound(id);
      if (part.role !== 'OWNER') return refuse(403, 'PART_DELETE_FORBIDDEN');
      const placed = store.followersOf(request.partition, id).map((f) => ({ follower: f, item: items.instruction(request.partition, f.instructionId) }));
      if (placed.length) {
        const blocking = placed.filter((p) => !p.item || p.item.role === 'VIEW');
        const freezeOwn = request.query.get('freezeOwn') === 'true';
        if (blocking.length || !freezeOwn) {
          const names = (blocking.length ? blocking : placed).map((p) => p.follower.name).join(', ');
          return refuse(409, 'PART_IN_USE', { names, count: String(placed.length), blocking: String(blocking.length) });
        }
      }
      const author = authorOf(request);
      store.atomically(() => {
        for (const p of placed) items.freeze(request.partition, p.follower.instructionId, id, author);
        store.deletePart(request.partition, id);
      });
      return noContent();
    },
  };
}
