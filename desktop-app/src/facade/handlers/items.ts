import crypto from 'crypto';
import type { BuildStore, ItemVersion, Partition, StoredItem } from '../../store/buildStore';
import { blocksOf, FrozenPart, frozenOf, InstructionBlock, PartBlock, partAsText, renderBlocks } from '../instructionRenderer';
import type { FacadeRequest } from '../types';
import { refuse } from './replies';

/*
 * Instructions and parts as This Mac keeps them (UA-545, design rules 27 to 29): the proxy's
 * snapshots, responses and commit rules (InstructionVersionAdapter, PartVersionAdapter,
 * InstructionComposer, PartRenderCascade), answered from the Build store.
 */

/** InstructionVersionAdapter.MAX_NAME_CHARS and PartService.MAX_NAME_CHARS. */
export const MAX_NAME_CHARS = 200;
/** PartService.MAX_TEXT_CHARS. */
export const MAX_PART_TEXT_CHARS = 350_000;
/** VersioningService.MAX_SNAPSHOT_CHARS. */
export const MAX_SNAPSHOT_CHARS = 350_000;
/** VersioningService.MAX_MESSAGE_CHARS. */
export const MAX_MESSAGE_CHARS = 500;
/** InstructionService.FALLBACK_NAME_CHARS. */
const FALLBACK_NAME_CHARS = 60;

/** The versioning routes' `:type` for the two kinds kept here besides agents. */
export const VERSIONED_INSTRUCTIONS = 'instructions';
export const VERSIONED_PARTS = 'parts';
export type ItemType = typeof VERSIONED_INSTRUCTIONS | typeof VERSIONED_PARTS;

/** An instruction as a version keeps it (InstructionSnapshot): a draft's `instruction` is ignored when it has blocks. */
export interface InstructionSnapshot {
  name: string;
  instruction: string;
  blocks?: InstructionBlock[];
  frozen: Record<string, FrozenPart>;
}

/** A part as a version keeps it (PartSnapshot). */
export interface PartSnapshot {
  name: string;
  text: string;
}

/** What an item's version keeps in the store, as an agent's does (agentsEdit.ts VersionRecord). */
export interface VersionRecord<S> {
  snapshot: S;
  reason: string;
  message: string | null;
  details: Record<string, string>;
  authorId: string;
  authorName: string | null;
}

/**
 * Names one save of a draft. Drawn, not counted: a window can hold the number of a draft that was published or discarded
 * since, and no later draft of the item may get that number again. Above the numbers that drafts used to count from 1, as
 * a new item's first draft still starts at, and below 2^53, which the page reads exactly (randomInt's own limit is 2^48).
 */
export const newRev = (): number => crypto.randomInt(2 ** 32, 2 ** 48);

/** What an item's draft keeps in the store (the proxy's draft row). */
export interface DraftRecord<S> {
  baseVersion: number;
  /** Names this save, for the next change to send back (newRev). */
  rev: number;
  snapshot: S;
  restoredFrom: number | null;
}

/** InstructionPartResponse: a part box as the reader sees it. */
export interface InstructionPartResponse {
  partId: string;
  name: string;
  creatorName: string | null;
  visibility: string | null;
  role: string | null;
  version: number | null;
  renderedVersion: number | null;
  latestVersion: number | null;
  unavailable: boolean;
  text: string;
}

/** Published blocks, the part text each rendered with, their text, and the parts the commit makes. */
export interface Composed {
  blocks: InstructionBlock[];
  frozen: Record<string, FrozenPart>;
  text: string;
  newParts: { id: string; name: string; text: string }[];
}

export interface Author {
  id: string;
  name: string | null;
}

/** The person a request is: their account, or This Mac. */
export function authorOf(request: FacadeRequest): Author {
  return request.identity.mode === 'none' ? { id: request.partition, name: null } : { id: request.identity.user.id, name: request.identity.user.name };
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const stringOr = (value: unknown, fallback: string): string | null => (value === undefined || value === null ? fallback : typeof value === 'string' ? value : null);

/** An instruction snapshot from JSON, read as the proxy's lenient decoder does; null when it isn't one. */
export function instructionSnapshotOf(value: unknown): InstructionSnapshot | null {
  if (!isRecord(value)) return null;
  const name = stringOr(value.name, '');
  const instruction = stringOr(value.instruction, '');
  if (name === null || instruction === null) return null;
  let blocks: InstructionBlock[] | undefined;
  if (value.blocks !== undefined && value.blocks !== null) {
    const read = blocksOf(value.blocks);
    if (!read) return null;
    blocks = read;
  }
  return { name, instruction, ...(blocks && { blocks }), frozen: frozenOf(value.frozen) };
}

/** A part snapshot from JSON; null when it isn't one. */
export function partSnapshotOf(value: unknown): PartSnapshot | null {
  if (!isRecord(value)) return null;
  const name = stringOr(value.name, '');
  const text = stringOr(value.text, '');
  return name === null || text === null ? null : { name, text };
}

/** The blocks, one text block holding `instruction` when the snapshot has none. */
export function contentOf(snapshot: InstructionSnapshot): InstructionBlock[] {
  return snapshot.blocks ?? [{ type: 'text', text: snapshot.instruction }];
}

export function hasParts(snapshot: InstructionSnapshot): boolean {
  return contentOf(snapshot).some((b) => b.type === 'part');
}

/** A JSON value with object keys sorted, so two snapshots compare by content (VersioningService.canonical). */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

/** What an instruction commit compares: the name and the blocks. */
export function comparableInstruction(snapshot: InstructionSnapshot): unknown {
  return { name: snapshot.name, blocks: contentOf(snapshot) };
}

/** The instruction's first line, without markdown markers, when nothing else names it (InstructionService.fallbackName). */
export function fallbackName(text: string): string {
  for (const line of text.split('\n')) {
    const cleaned = line.trim().replace(/^[#*\-> ]+/, '').replace(/\*+$/, '');
    if (cleaned.trim()) return cleaned.length > FALLBACK_NAME_CHARS ? `${cleaned.slice(0, FALLBACK_NAME_CHARS - 1).trimEnd()}…` : cleaned;
  }
  return 'Untitled instruction';
}

/** A part's name and text when they make a part (PartService.validated), or the refusal. */
export function validatedPart(name: string, text: string): PartSnapshot | Response {
  const cleanName = name.trim();
  if (!cleanName) return refuse(400, 'PART_NAME_BLANK');
  if (cleanName.length > MAX_NAME_CHARS) return refuse(400, 'PART_NAME_TOO_LONG', { max: String(MAX_NAME_CHARS) });
  if (!text.trim()) return refuse(400, 'PART_TEXT_BLANK');
  if (text.length > MAX_PART_TEXT_CHARS) return refuse(400, 'PART_TEXT_TOO_LONG', { max: String(MAX_PART_TEXT_CHARS) });
  return { name: cleanName, text };
}

/** A draft of an instruction as it is kept (InstructionVersionAdapter.normalize), or the refusal. */
export function normalizedInstructionDraft(value: unknown): InstructionSnapshot | Response {
  const snapshot = instructionSnapshotOf(value);
  if (!snapshot) return refuse(400, 'VERSION_DRAFT_INVALID', { problem: 'it is not an instruction' });
  if (snapshot.name.length > MAX_NAME_CHARS) return refuse(400, 'VERSION_DRAFT_INVALID', { problem: 'the name is too long' });
  if (JSON.stringify(snapshot).length > MAX_SNAPSHOT_CHARS) return refuse(400, 'VERSION_DRAFT_INVALID', { problem: 'it is too large' });
  return snapshot;
}

/** A draft of a part as it is kept (PartVersionAdapter.normalize), or the refusal. */
export function normalizedPartDraft(value: unknown): PartSnapshot | Response {
  const snapshot = partSnapshotOf(value);
  if (!snapshot) return refuse(400, 'VERSION_DRAFT_INVALID', { problem: 'it is not a part' });
  if (snapshot.name.trim().length > MAX_NAME_CHARS) return refuse(400, 'PART_NAME_TOO_LONG', { max: String(MAX_NAME_CHARS) });
  if (snapshot.text.length > MAX_PART_TEXT_CHARS) return refuse(400, 'PART_TEXT_TOO_LONG', { max: String(MAX_PART_TEXT_CHARS) });
  return snapshot;
}

/** The frozen parts of an instruction row: its own `frozen`, else what its part boxes rendered with (a pulled row's `parts`). */
function rowFrozen(snapshot: Record<string, unknown>): Record<string, FrozenPart> {
  if (isRecord(snapshot.frozen)) return frozenOf(snapshot.frozen);
  const out: Record<string, FrozenPart> = {};
  for (const part of Array.isArray(snapshot.parts) ? snapshot.parts : []) {
    if (!isRecord(part) || typeof part.partId !== 'string') continue;
    out[part.partId] = { name: typeof part.name === 'string' ? part.name : '', version: typeof part.renderedVersion === 'number' ? part.renderedVersion : 0, text: typeof part.text === 'string' ? part.text : '' };
  }
  return out;
}

/** An instruction row's latest version as a version keeps it (InstructionSnapshot.of): what a commit compares and sync pushes. */
export function publishedInstructionOf(item: StoredItem): InstructionSnapshot {
  const s = isRecord(item.snapshot) ? item.snapshot : {};
  const instruction = typeof s.instruction === 'string' ? s.instruction : '';
  return { name: item.name, instruction, blocks: blocksOf(s.blocks) ?? [{ type: 'text', text: instruction }], frozen: rowFrozen(s) };
}

/** A part row's latest version as a version keeps it (PartSnapshot.of). */
export function publishedPartOf(item: StoredItem): PartSnapshot {
  const text = isRecord(item.snapshot) ? item.snapshot.text : null;
  return { name: item.name, text: typeof text === 'string' ? text : '' };
}

const recordOf = <S>(version: ItemVersion, read: (value: unknown) => S | null): (VersionRecord<S> & { version: number; createdAt: string }) | null => {
  const r = version.record as VersionRecord<unknown>;
  if (!isRecord(r)) return null;
  const snapshot = read(r.snapshot);
  if (!snapshot) return null;
  return {
    snapshot,
    reason: typeof r.reason === 'string' ? r.reason : 'BASELINE',
    message: typeof r.message === 'string' ? r.message : null,
    details: isRecord(r.details) ? Object.fromEntries(Object.entries(r.details).map(([k, v]) => [k, String(v)])) : {},
    authorId: typeof r.authorId === 'string' ? r.authorId : '',
    authorName: typeof r.authorName === 'string' ? r.authorName : null,
    version: version.version,
    createdAt: version.createdAt,
  };
};

/** The item model over the Build store: reads, responses, composing, commits and the re-render cascade. */
export class Items {
  private readonly newId: () => string;

  constructor(readonly store: BuildStore, options: { newId?: () => string; log?: (event: string, fields?: Record<string, string | number | null>) => void } = {}) {
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.log = options.log ?? (() => undefined);
  }

  private readonly log: (event: string, fields?: Record<string, string | number | null>) => void;

  mintId(): string {
    return this.newId();
  }

  // Parts

  /** A part with a version, live in the partition; null for one that is only a draft, gone or unknown. */
  part(partition: Partition, id: string): StoredItem | null {
    const part = this.store.part(partition, id);
    return part && part.version >= 1 ? part : null;
  }

  partText(part: StoredItem): string {
    const text = isRecord(part.snapshot) ? part.snapshot.text : null;
    return typeof text === 'string' ? text : '';
  }

  /** A part's version: the row's for its latest, else its kept version record's; null when this Mac has no such version. */
  partVersion(partition: Partition, part: StoredItem, version: number): FrozenPart | null {
    if (version === part.version) return { name: part.name, version, text: this.partText(part) };
    const record = this.partVersions(partition, part).find((v) => v.version === version);
    return record ? { name: record.snapshot.name, version, text: record.snapshot.text } : null;
  }

  /** A part's versions, oldest first; a part this Mac has no history of shows its published copy as the baseline. */
  partVersions(partition: Partition, part: StoredItem): (VersionRecord<PartSnapshot> & { version: number; createdAt: string })[] {
    const kept = this.store.partVersions(partition, part.id).map((v) => recordOf(v, partSnapshotOf)).filter((v): v is NonNullable<typeof v> => !!v);
    if (kept.length || part.version < 1) return kept;
    return [{ snapshot: { name: part.name, text: this.partText(part) }, reason: 'BASELINE', message: null, details: {}, authorId: this.creatorOf(part), authorName: null, version: part.version, createdAt: part.updatedAt }];
  }

  /** Who made the part: kept on the row when known; this partition for its own; unknown (empty) for one the sync pulled from someone else. */
  creatorOf(part: StoredItem): string {
    const id = isRecord(part.snapshot) ? part.snapshot.creatorId : null;
    return typeof id === 'string' ? id : part.role === 'OWNER' ? part.accountId : '';
  }

  /** Who else can see the part: kept on the row when known; else private for this partition's own, shared for one shared with it. */
  visibilityOf(part: StoredItem): string {
    const visibility = isRecord(part.snapshot) ? part.snapshot.visibility : null;
    return typeof visibility === 'string' ? visibility : part.role === 'OWNER' ? 'private' : 'shared';
  }

  /** PartResponse. */
  partResponse(part: StoredItem, extras: { draft?: { baseVersion: number; updatedAt: string } | null } = {}): Record<string, unknown> {
    const s = isRecord(part.snapshot) ? part.snapshot : {};
    return {
      id: part.id,
      version: part.version,
      name: part.name,
      text: this.partText(part),
      role: part.role,
      creatorId: this.creatorOf(part),
      creatorName: typeof s.creatorName === 'string' ? s.creatorName : null,
      visibility: this.visibilityOf(part),
      createdAt: typeof s.createdAt === 'string' ? s.createdAt : part.createdAt,
      updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : part.updatedAt,
      draft: extras.draft ?? null,
    };
  }

  /** Writes a part's version: its row and its version record, in the caller's transaction. */
  writePart(partition: Partition, input: { id: string; version: number; snapshot: PartSnapshot; record: Omit<VersionRecord<PartSnapshot>, 'snapshot'>; current: StoredItem | null }): StoredItem {
    const now = this.store.stamp();
    const previous = input.current && isRecord(input.current.snapshot) ? input.current.snapshot : {};
    const origin = input.current?.origin ?? 'local';
    const part = this.store.putPart(partition, {
      id: input.id,
      name: input.snapshot.name,
      origin,
      role: input.current?.role ?? 'OWNER',
      version: input.version,
      pendingSync: true,
      snapshot: {
        id: input.id, version: input.version, name: input.snapshot.name, text: input.snapshot.text, role: input.current?.role ?? 'OWNER',
        creatorId: typeof previous.creatorId === 'string' ? previous.creatorId : partition,
        creatorName: typeof previous.creatorName === 'string' ? previous.creatorName : null,
        visibility: typeof previous.visibility === 'string' ? previous.visibility : 'private',
        createdAt: typeof previous.createdAt === 'string' && input.version > 1 ? previous.createdAt : now,
        updatedAt: now,
      },
    });
    this.store.keepPartVersion(partition, input.id, input.version, { snapshot: input.snapshot, ...input.record } satisfies VersionRecord<PartSnapshot>);
    return part;
  }

  // Instructions

  /** An instruction row live in the partition, with or without a version. */
  instruction(partition: Partition, id: string): StoredItem | null {
    return this.store.instruction(partition, id);
  }

  /** The instruction as its latest version keeps it. */
  published(item: StoredItem): InstructionSnapshot {
    return publishedInstructionOf(item);
  }

  /** An instruction's versions, oldest first; one this Mac has no history of shows its published copy as the baseline. */
  instructionVersions(partition: Partition, item: StoredItem): (VersionRecord<InstructionSnapshot> & { version: number; createdAt: string })[] {
    const kept = this.store.instructionVersions(partition, item.id).map((v) => recordOf(v, instructionSnapshotOf)).filter((v): v is NonNullable<typeof v> => !!v);
    if (kept.length || item.version < 1) return kept;
    const s = isRecord(item.snapshot) ? item.snapshot : {};
    return [{ snapshot: this.published(item), reason: 'BASELINE', message: null, details: {}, authorId: item.accountId, authorName: null, version: item.version, createdAt: typeof s.createdAt === 'string' ? s.createdAt : item.updatedAt }];
  }

  /** One part box per part block, as this partition sees the part (InstructionComposer.describe). */
  describe(partition: Partition, blocks: readonly InstructionBlock[], frozen: Record<string, FrozenPart>): InstructionPartResponse[] {
    return blocks.filter((b): b is PartBlock => b.type === 'part').map((block) => {
      const shown = frozen[block.partId];
      const latest = this.part(partition, block.partId);
      if (!latest) {
        return {
          partId: block.partId, name: shown?.name ?? '', creatorName: null, visibility: null, role: null, version: block.version,
          renderedVersion: shown?.version ?? null, latestVersion: null, unavailable: true, text: shown?.text ?? '',
        };
      }
      const s = isRecord(latest.snapshot) ? latest.snapshot : {};
      return {
        partId: block.partId, name: latest.name, creatorName: typeof s.creatorName === 'string' ? s.creatorName : null,
        visibility: this.visibilityOf(latest), role: latest.role, version: block.version,
        renderedVersion: shown?.version ?? null, latestVersion: latest.version, unavailable: false, text: shown?.text ?? '',
      };
    });
  }

  /** InstructionResponse of the row's latest version. */
  instructionResponse(partition: Partition, item: StoredItem, extras: Record<string, unknown> = {}): Record<string, unknown> {
    const published = this.published(item);
    return this.responseOf(partition, item, { version: item.version, snapshot: published, createdAt: this.createdAtOf(item) }, extras);
  }

  /** InstructionResponse of one version: the latest's is the row's, an earlier one's its record's. Null when this Mac hasn't it. */
  versionResponse(partition: Partition, item: StoredItem, version: number): Record<string, unknown> | null {
    if (item.version < 1) return null;
    if (version === item.version) return this.instructionResponse(partition, item);
    const record = this.instructionVersions(partition, item).find((v) => v.version === version);
    if (!record) return null;
    const snapshot = { ...record.snapshot, blocks: contentOf(record.snapshot) };
    return this.responseOf(partition, item, { version, snapshot, createdAt: record.createdAt });
  }

  /** A new instruction that is only its draft, as version 0 (InstructionService.unpublishedResponse). */
  unpublishedResponse(partition: Partition, item: StoredItem, draft: { snapshot: InstructionSnapshot; updatedAt: string; baseVersion: number }): Record<string, unknown> {
    const content = contentOf(draft.snapshot);
    return {
      id: item.id, version: 0, name: draft.snapshot.name, instruction: renderBlocks(content), icon: null, color: null, tags: null, category: null,
      role: 'OWNER', createdAt: null, blocks: content, parts: this.describe(partition, content, {}),
      draft: { baseVersion: draft.baseVersion, updatedAt: draft.updatedAt }, usageCount: null, lastUsedAt: null,
    };
  }

  private createdAtOf(item: StoredItem): string | null {
    const s = isRecord(item.snapshot) ? item.snapshot : {};
    return typeof s.createdAt === 'string' ? s.createdAt : null;
  }

  private responseOf(partition: Partition, item: StoredItem, at: { version: number; snapshot: InstructionSnapshot; createdAt: string | null }, extras: Record<string, unknown> = {}): Record<string, unknown> {
    const s = isRecord(item.snapshot) ? item.snapshot : {};
    const blocks = contentOf(at.snapshot);
    return {
      id: item.id,
      version: at.version,
      name: at.snapshot.name || item.name,
      instruction: at.snapshot.instruction,
      icon: s.icon ?? null,
      color: s.color ?? null,
      tags: s.tags ?? null,
      category: s.category ?? null,
      role: item.role,
      createdAt: at.createdAt,
      blocks,
      parts: this.describe(partition, blocks, at.snapshot.frozen),
      draft: null,
      usageCount: null,
      lastUsedAt: null,
      ...extras,
    };
  }

  /**
   * `blocks` as `author` publishes them on `instructionId` over `base`, the published snapshot (null
   * for a new instruction), as InstructionComposer.compose does: a part appears once; a part block
   * names a part this Mac holds, at a version it has, unless it is unchanged since `base` (the part
   * isn't shared with this account any more) and keeps the text it rendered with; a new part box
   * needs a name and text and becomes a part. With `system` (a re-render) each part renders the
   * version it names, its latest when it follows; one that is gone keeps the text it had.
   */
  compose(partition: Partition, blocks: readonly InstructionBlock[], base: InstructionSnapshot | null, system = false): Composed | Response {
    const before = new Map((base ? contentOf(base) : []).filter((b): b is PartBlock => b.type === 'part').map((b) => [b.partId, b]));
    const placed = new Set<string>();
    const published: InstructionBlock[] = [];
    const frozen: Record<string, FrozenPart> = {};
    const newParts: Composed['newParts'] = [];
    for (const block of blocks) {
      if (block.type === 'text') {
        published.push(block);
        continue;
      }
      if (block.type === 'newpart') {
        if (!block.name.trim() || !block.text.trim()) return refuse(400, 'INSTRUCTION_NEW_PART_EMPTY');
        const part = validatedPart(block.name, block.text);
        if (part instanceof Response) return part;
        const id = this.newId();
        placed.add(id);
        newParts.push({ id, ...part });
        published.push({ type: 'part', partId: id, version: null });
        frozen[id] = { name: part.name, version: 1, text: part.text };
        continue;
      }
      if (placed.has(block.partId)) return refuse(400, 'INSTRUCTION_PART_DUPLICATE');
      placed.add(block.partId);
      const previous = base?.frozen[block.partId];
      const was = before.get(block.partId);
      const rendered = system ? this.systemRendered(partition, block, previous) : this.rendered(partition, block, !!was && was.version === block.version, previous);
      if (rendered instanceof Response) return rendered;
      frozen[block.partId] = rendered;
      published.push(block);
    }
    return { blocks: published, frozen, text: renderBlocks(published, frozen), newParts };
  }

  private rendered(partition: Partition, block: PartBlock, unchanged: boolean, previous: FrozenPart | undefined): FrozenPart | Response {
    const name = previous?.name ?? block.partId;
    const latest = this.part(partition, block.partId);
    if (!latest) return unchanged && previous ? previous : refuse(400, 'PART_NOT_FOUND', { name });
    if (block.version === null) return { name: latest.name, version: latest.version, text: this.partText(latest) };
    return this.partVersion(partition, latest, block.version) ?? refuse(400, 'PART_VERSION_NOT_FOUND', { name: latest.name, version: String(block.version) });
  }

  private systemRendered(partition: Partition, block: PartBlock, previous: FrozenPart | undefined): FrozenPart | Response {
    const latest = this.part(partition, block.partId);
    const row = latest ? (block.version === null ? { name: latest.name, version: latest.version, text: this.partText(latest) } : this.partVersion(partition, latest, block.version)) : null;
    return row ?? previous ?? refuse(400, 'PART_NOT_FOUND', { name: block.partId });
  }

  /**
   * Writes an instruction's version in the caller's transaction: the parts its new part boxes make
   * (v1 each, CREATED from this instruction), the row that answers as its latest, the version
   * record and, through the row, the followers index.
   */
  writeInstruction(partition: Partition, input: {
    id: string; version: number; name: string; composed: Composed; current: StoredItem | null; author: Author;
    reason: string; message?: string | null; details?: Record<string, string>; extra?: Record<string, unknown>;
  }): StoredItem {
    const now = this.store.stamp();
    for (const part of input.composed.newParts) {
      this.writePart(partition, {
        id: part.id, version: 1, snapshot: { name: part.name, text: part.text }, current: null,
        record: { reason: 'CREATED', message: null, details: { fromInstruction: input.id }, authorId: input.author.id, authorName: input.author.name },
      });
    }
    const previous = input.current && isRecord(input.current.snapshot) ? input.current.snapshot : {};
    const snapshot: InstructionSnapshot = { name: input.name, instruction: input.composed.text, blocks: input.composed.blocks, frozen: input.composed.frozen };
    const role = input.current?.role ?? 'OWNER';
    const item = this.store.putInstruction(partition, {
      id: input.id,
      name: input.name,
      origin: input.current?.origin ?? 'local',
      role,
      version: input.version,
      pendingSync: true,
      snapshot: {
        id: input.id, version: input.version, name: input.name, instruction: input.composed.text,
        icon: previous.icon ?? null, color: previous.color ?? null, tags: previous.tags ?? null, category: previous.category ?? null,
        role, createdAt: now, blocks: input.composed.blocks, parts: this.describe(partition, input.composed.blocks, input.composed.frozen), frozen: input.composed.frozen,
        ...input.extra,
      },
    });
    this.store.keepInstructionVersion(partition, input.id, input.version, {
      snapshot, reason: input.reason, message: input.message ?? null, details: input.details ?? {}, authorId: input.author.id, authorName: input.author.name,
    } satisfies VersionRecord<InstructionSnapshot>);
    return item;
  }

  /**
   * A part's new version re-rendered into every instruction here that follows it (design rules 7
   * and 29, PartRenderCascade.run): each follower, oldest placement first, gets a version of its
   * own (PART_UPDATED, by the part's committer, details partId, from, to and by), in the caller's
   * transaction. A follower already at that version, or whose render is refused, is left as it is.
   */
  cascade(partition: Partition, partId: string, to: number, author: Author): string[] {
    const done: string[] = [];
    for (const follower of this.store.followersOf(partition, partId)) {
      if (follower.mode !== 'latest') continue;
      const item = this.instruction(partition, follower.instructionId);
      if (!item || item.version < 1) continue;
      const base = this.published(item);
      const from = base.frozen[partId]?.version;
      if (from !== undefined && from >= to) continue;
      const composed = this.compose(partition, contentOf(base), base, true);
      if (composed instanceof Response || !composed.text.trim()) {
        this.log('re-render refused', { instructionId: item.id, partId, to });
        continue;
      }
      this.writeInstruction(partition, {
        id: item.id, version: item.version + 1, name: item.name, composed, current: item, author, reason: 'PART_UPDATED',
        details: { partId, from: from === undefined ? '' : String(from), to: String(to), by: author.id },
      });
      done.push(item.id);
    }
    return done;
  }

  /** An instruction's box of `partId` turned into the text it last rendered with (PART_REMOVED): the part is being deleted. */
  freeze(partition: Partition, instructionId: string, partId: string, author: Author): void {
    const item = this.instruction(partition, instructionId);
    if (!item || item.version < 1) return;
    const base = this.published(item);
    const text = base.frozen[partId]?.text ?? '';
    const blocks = partAsText(contentOf(base), partId, text);
    const composed = this.compose(partition, blocks, base, true);
    if (composed instanceof Response) return;
    this.writeInstruction(partition, { id: item.id, version: item.version + 1, name: item.name, composed, current: item, author, reason: 'PART_REMOVED', details: { partId } });
  }
}
