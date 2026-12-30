import type { Partition, StoredItem } from '../../store/buildStore';
import type { FacadeRequest, Handler, RouteParams } from '../types';
import {
  authorOf, canonical, comparableInstruction, contentOf, DraftRecord, fallbackName, hasParts, InstructionSnapshot, Items, ItemType, MAX_MESSAGE_CHARS,
  newRev, normalizedInstructionDraft, normalizedPartDraft, PartSnapshot, validatedPart, VERSIONED_INSTRUCTIONS, VERSIONED_PARTS, VersionRecord,
} from './items';
import { bodyOf, isString, json, refuse } from './replies';

const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;

type Snapshot = InstructionSnapshot | PartSnapshot;

/** An item as published, the way VersioningService reads it: version 0 is a new item only its author's draft holds. */
interface Published {
  item: StoredItem;
  version: number;
  snapshot: Snapshot;
  editable: boolean;
}

type VersionEntry = VersionRecord<Snapshot> & { version: number; createdAt: string };

const EMPTY_INSTRUCTION: InstructionSnapshot = { name: '', instruction: '', frozen: {} };
const EMPTY_PART: PartSnapshot = { name: '', text: '' };

/** The kind's own rules, the rest being one versioning system (InstructionVersionAdapter, PartVersionAdapter). */
interface Kind {
  type: ItemType;
  item(partition: Partition, id: string): StoredItem | null;
  published(item: StoredItem): Snapshot;
  empty: Snapshot;
  normalize(value: unknown): Snapshot | Response;
  comparable(snapshot: Snapshot): unknown;
  restorable(snapshot: Snapshot): Snapshot;
  render(snapshot: Snapshot): string;
  versions(partition: Partition, item: StoredItem): VersionEntry[];
  draft(partition: Partition, id: string): { draft: unknown; updatedAt: string } | null;
  saveDraft(partition: Partition, id: string, draft: DraftRecord<Snapshot>): void;
  deleteDraft(partition: Partition, id: string): boolean;
  discard(partition: Partition, id: string): void;
  commit(request: FacadeRequest, published: Published, draft: DraftRecord<Snapshot>, message: string | null): Response | number;
}

/**
 * The versioning routes for instructions and parts as This Mac keeps them (UA-545), the proxy's
 * VersioningService rules: drafts saved as a person edits (checked only at commit), Commit making
 * the next version and the published copy at once, history, Compare and Restore. A draft that
 * started before the published version commits onto it when every version since was a part
 * re-rendered (rule 8, `rebaseable`). A part's commit re-renders its followers in the same
 * transaction (rule 29).
 */
export function itemVersioningHandlers(items: Items): Record<string, Handler> {
  const { store } = items;

  const draftOf = (kind: Kind, partition: Partition, id: string): (DraftRecord<Snapshot> & { updatedAt: string }) | null => {
    const entry = kind.draft(partition, id);
    const d = entry?.draft as DraftRecord<unknown> | undefined;
    if (!entry || !d || typeof d !== 'object' || typeof d.rev !== 'number' || typeof d.baseVersion !== 'number') return null;
    const snapshot = kind.normalize(d.snapshot);
    if (snapshot instanceof Response) return null;
    return { baseVersion: d.baseVersion, rev: d.rev, snapshot, restoredFrom: typeof d.restoredFrom === 'number' ? d.restoredFrom : null, updatedAt: entry.updatedAt };
  };

  const instructions: Kind = {
    type: VERSIONED_INSTRUCTIONS,
    item: (partition, id) => items.instruction(partition, id),
    published: (item) => items.published(item),
    empty: EMPTY_INSTRUCTION,
    normalize: normalizedInstructionDraft,
    comparable: (s) => comparableInstruction(s as InstructionSnapshot),
    restorable: (s) => ({ ...(s as InstructionSnapshot), blocks: contentOf(s as InstructionSnapshot) }),
    render: (s) => `${(s as InstructionSnapshot).name}\n\n${(s as InstructionSnapshot).instruction}`,
    versions: (partition, item) => items.instructionVersions(partition, item),
    draft: (partition, id) => store.instructionDraft(partition, id),
    saveDraft: (partition, id, draft) => store.saveInstructionDraft(partition, id, draft),
    deleteDraft: (partition, id) => store.deleteInstructionDraft(partition, id),
    discard: (partition, id) => void store.deleteInstruction(partition, id),
    commit: (request, published, draft, message) => {
      const snapshot = draft.snapshot as InstructionSnapshot;
      const base = published.version === 0 ? null : (published.snapshot as InstructionSnapshot);
      if (snapshot.blocks === undefined && base && hasParts(base)) return refuse(409, 'INSTRUCTION_HAS_PARTS');
      const composed = items.compose(request.partition, contentOf(snapshot), base);
      if (composed instanceof Response) return composed;
      if (!composed.text.trim()) return refuse(400, 'INSTRUCTION_TEXT_BLANK');
      const name = snapshot.name.trim() || (base ? published.item.name : '') || fallbackName(composed.text);
      const author = authorOf(request);
      const version = published.version + 1;
      store.atomically(() => {
        items.writeInstruction(request.partition, {
          id: published.item.id, version, name, composed, current: published.item, author, reason: reasonOf(published, draft), message, details: detailsOf(draft),
        });
        store.deleteInstructionDraft(request.partition, published.item.id);
      });
      return version;
    },
  };

  const parts: Kind = {
    type: VERSIONED_PARTS,
    item: (partition, id) => store.part(partition, id),
    published: (item) => ({ name: item.name, text: items.partText(item) }),
    empty: EMPTY_PART,
    normalize: normalizedPartDraft,
    comparable: (s) => s,
    restorable: (s) => s,
    render: (s) => `${(s as PartSnapshot).name}\n\n${(s as PartSnapshot).text}`,
    versions: (partition, item) => items.partVersions(partition, item),
    draft: (partition, id) => store.partDraft(partition, id),
    saveDraft: (partition, id, draft) => store.savePartDraft(partition, id, draft),
    deleteDraft: (partition, id) => store.deletePartDraft(partition, id),
    discard: (partition, id) => void store.deletePart(partition, id),
    commit: (request, published, draft, message) => {
      const part = validatedPart((draft.snapshot as PartSnapshot).name, (draft.snapshot as PartSnapshot).text);
      if (part instanceof Response) return part;
      const author = authorOf(request);
      const version = published.version + 1;
      store.atomically(() => {
        items.writePart(request.partition, {
          id: published.item.id, version, snapshot: part, current: published.item,
          record: { reason: reasonOf(published, draft), message, details: detailsOf(draft), authorId: author.id, authorName: author.name },
        });
        store.deletePartDraft(request.partition, published.item.id);
        items.cascade(request.partition, published.item.id, version, author);
      });
      return version;
    },
  };

  const kinds: Record<ItemType, Kind> = { [VERSIONED_INSTRUCTIONS]: instructions, [VERSIONED_PARTS]: parts };

  /** The versioned item a request names, or the refusal. */
  const versioned = (request: FacadeRequest, params: RouteParams): { kind: Kind; published: Published } | Response => {
    const kind = kinds[params.type as ItemType];
    if (!kind) return refuse(404, 'VERSION_ITEM_NOT_FOUND');
    const item = kind.item(request.partition, params.entityId ?? '');
    if (!item) return refuse(404, 'VERSION_ITEM_NOT_FOUND');
    const published: Published = item.version < 1
      ? { item, version: 0, snapshot: kind.empty, editable: true }
      : { item, version: item.version, snapshot: kind.published(item), editable: item.role !== 'VIEW' };
    return { kind, published };
  };

  /** Whether a draft from `base` commits onto `current`: every version since was a part re-rendered (VersioningService.rebaseable). */
  const rebaseable = (kind: Kind, partition: Partition, item: StoredItem, base: number, current: number): boolean => {
    if (base < 1 || base >= current) return false;
    const since = kind.versions(partition, item).filter((v) => v.version > base && v.version <= current);
    return since.length === current - base && since.every((v) => v.reason === 'PART_UPDATED');
  };

  const summaryOfDraft = (d: DraftRecord<Snapshot> & { updatedAt: string }) => ({ baseVersion: d.baseVersion, rev: d.rev, updatedAt: d.updatedAt, restoredFrom: d.restoredFrom });

  const draftResponse = (kind: Kind, partition: Partition, published: Published, draft: (DraftRecord<Snapshot> & { updatedAt: string }) | null) => ({
    publishedVersion: published.version,
    draft: draft ? summaryOfDraft(draft) : null,
    snapshot: draft ? draft.snapshot : null,
    rebaseable: !!draft && rebaseable(kind, partition, published.item, draft.baseVersion, published.version),
  });

  const save = (kind: Kind, partition: Partition, id: string, draft: DraftRecord<Snapshot>) => {
    kind.saveDraft(partition, id, draft);
    return draftOf(kind, partition, id)!;
  };

  const summaryOf = (v: VersionEntry) => ({ version: v.version, createdAt: v.createdAt, authorId: v.authorId, authorName: v.authorName, reason: v.reason, message: v.message, details: v.details });

  const revOf = (value: unknown): number | null | undefined => (value === undefined || value === null ? null : typeof value === 'number' ? value : undefined);

  return {
    'versioning.draftGet': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      const { kind, published } = found;
      return json(draftResponse(kind, request.partition, published, published.editable ? draftOf(kind, request.partition, published.item.id) : null));
    },

    'versioning.draftPut': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      const { kind, published } = found;
      if (!published.editable) return refuse(403, 'VERSION_NOT_EDITABLE');
      const body = await bodyOf(request);
      const rev = revOf(body?.rev);
      if (!body || typeof body.baseVersion !== 'number' || rev === undefined) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const snapshot = kind.normalize(body.snapshot);
      if (snapshot instanceof Response) return snapshot;
      const current = draftOf(kind, request.partition, published.item.id);
      if ((current?.rev ?? null) !== rev) return refuse(409, 'VERSION_DRAFT_CHANGED');
      const saved = save(kind, request.partition, published.item.id, { baseVersion: body.baseVersion, rev: newRev(), snapshot, restoredFrom: current?.restoredFrom ?? null });
      return json(draftResponse(kind, request.partition, published, saved));
    },

    /** Discarding the draft of a new item (version 0) deletes it (design rule 37). */
    'versioning.draftDelete': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      const { kind, published } = found;
      if (!published.editable) return refuse(403, 'VERSION_NOT_EDITABLE');
      const rev = request.query.get('rev')?.trim() || null;
      if (rev && !/^[+-]?\d+$/.test(rev)) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const current = draftOf(kind, request.partition, published.item.id);
      if (current && (rev === null || current.rev !== Number(rev))) return refuse(409, 'VERSION_DRAFT_CHANGED');
      store.atomically(() => {
        kind.deleteDraft(request.partition, published.item.id);
        if (published.version === 0) kind.discard(request.partition, published.item.id);
      });
      return json(draftResponse(kind, request.partition, published, null));
    },

    'versioning.versions': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      const { kind, published } = found;
      const before = Number.parseInt(request.query.get('before') ?? '', 10);
      const limit = Math.min(MAX_PAGE, Math.max(1, Number.parseInt(request.query.get('limit') ?? '', 10) || DEFAULT_PAGE));
      const all = kind.versions(request.partition, published.item).sort((a, b) => b.version - a.version).filter((v) => Number.isNaN(before) || v.version < before);
      const shown = all.slice(0, limit);
      const draft = published.editable ? draftOf(kind, request.partition, published.item.id) : null;
      return json({
        type: kind.type,
        entityId: published.item.id,
        publishedVersion: published.version,
        versions: shown.map(summaryOf),
        nextBefore: all.length > limit ? shown[shown.length - 1].version : null,
        draft: draft ? summaryOfDraft(draft) : null,
      });
    },

    'versioning.version': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      const { kind, published } = found;
      const number = Number.parseInt(params.version ?? '', 10);
      if (Number.isNaN(number)) return refuse(400, 'MISSING_PARAMETER', { name: 'version' });
      const version = kind.versions(request.partition, published.item).find((v) => v.version === number);
      if (!version) return refuse(404, 'VERSION_NOT_FOUND', { version: String(number) });
      return json({ summary: summaryOf(version), snapshot: version.snapshot, text: kind.render(version.snapshot) });
    },

    'versioning.restore': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      const { kind, published } = found;
      if (!published.editable) return refuse(403, 'VERSION_NOT_EDITABLE');
      const body = await bodyOf(request);
      const rev = revOf(body?.rev);
      if (!body || typeof body.version !== 'number' || rev === undefined) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const version = kind.versions(request.partition, published.item).find((v) => v.version === body.version);
      if (!version) return refuse(404, 'VERSION_NOT_FOUND', { version: String(body.version) });
      const current = draftOf(kind, request.partition, published.item.id);
      if ((current?.rev ?? null) !== rev) return refuse(409, 'VERSION_DRAFT_CHANGED');
      const saved = save(kind, request.partition, published.item.id, {
        baseVersion: published.version, rev: newRev(), snapshot: kind.restorable(version.snapshot), restoredFrom: version.version,
      });
      return json(draftResponse(kind, request.partition, published, saved));
    },

    'versioning.commit': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      const { kind, published } = found;
      const body = await bodyOf(request);
      if (!body || typeof body.rev !== 'number' || (body.message !== undefined && body.message !== null && !isString(body.message))) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const message = isString(body.message) && body.message.trim() ? body.message.trim() : null;
      if ((message?.length ?? 0) > MAX_MESSAGE_CHARS) return refuse(400, 'VERSION_MESSAGE_TOO_LONG', { max: String(MAX_MESSAGE_CHARS) });
      if (!published.editable) return refuse(403, 'VERSION_NOT_EDITABLE');
      const draft = draftOf(kind, request.partition, published.item.id);
      if (!draft) return refuse(400, 'VERSION_NOTHING_TO_COMMIT', { version: String(published.version) });
      if (draft.rev !== body.rev) return refuse(409, 'VERSION_DRAFT_CHANGED');
      if (draft.baseVersion !== published.version && !rebaseable(kind, request.partition, published.item, draft.baseVersion, published.version)) {
        return refuse(409, 'VERSION_CHANGED_SINCE_DRAFT', { base: String(draft.baseVersion), current: String(published.version) });
      }
      if (published.version > 0 && canonical(kind.comparable(draft.snapshot)) === canonical(kind.comparable(published.snapshot))) {
        kind.deleteDraft(request.partition, published.item.id);
        return refuse(400, 'VERSION_NOTHING_TO_COMMIT', { version: String(published.version) });
      }
      const committed = kind.commit(request, published, draft, message);
      return committed instanceof Response ? committed : json({ version: committed });
    },
  };
}

/** Why the commit's version was made (VersioningService.commit). */
function reasonOf(published: Published, draft: DraftRecord<Snapshot>): string {
  if (published.version === 0) return 'CREATED';
  return draft.restoredFrom !== null ? 'RESTORED' : 'COMMITTED';
}

function detailsOf(draft: DraftRecord<Snapshot>): Record<string, string> {
  return draft.restoredFrom !== null ? { restoredFrom: String(draft.restoredFrom) } : {};
}
