import { refusedAddress, storeForAddresses } from '../connectors/cloudAddresses';
import { BUILT_IN_TOOL_TYPES, type CloudKey, type ConnectorKeys, type HeldKey, type KeyUser, mayLeave, NONE_STORED } from '../connectors/keys';
import { isSealingKey, seal, type Sealed, type SealingKey } from '../connectors/sealing';
import { FACADE_CODES } from '../facade/types';
import type { ApiReply } from '../runner/api';
import type { LogFields } from '../runner/log';
import type { SyncClient } from './syncClient';
import { SYNC_CODES, SyncError } from './syncError';

/** The auth type a connector's key goes up as, the one the pages save it with. */
const KEY_AUTH_TYPE = 'api_key';
/** The cloud's answer to a key sealed with a sealing key that isn't the current one: seal it again with the new one. */
const KEY_SEALING_KEY_CHANGED = 'KEY_SEALING_KEY_CHANGED';
/** Its answer to one that may replace another key than the one it has, which stays. */
const { KEY_CHANGED_MEANWHILE } = FACADE_CODES;

/** What a server says of a body with a field it doesn't know, in the codes it has for any body that is wrong. */
const GENERAL_REFUSALS: ReadonlySet<string | null> = new Set([null, 'INVALID_REQUEST', 'INVALID_REQUEST_FORMAT']);

/**
 * Whether a save that said which key it may replace was refused by a server from before that field, as
 * one answers during a rollout and after a rollback. That says nothing of the key: it goes again.
 */
export const refusedByAnOlderServer = (reply: ApiReply, code: string | null, saidWhichKey: boolean): boolean => saidWhichKey && reply.status === 400 && GENERAL_REFUSALS.has(code);

/** A connector of the account as the uploader needs it: the key it uses and where it takes it. */
export interface KeyedConnector extends KeyUser {
  /** The cloud has the connector: a key goes up only for one it has. */
  synced: boolean;
  /** The cloud said that it has a key for it. */
  inCloud: boolean;
}

export interface KeyUploaderDeps {
  client: Pick<SyncClient, 'sealingKey' | 'storeSealed'>;
  keys: Pick<ConnectorKeys, 'read' | 'has' | 'goesTo' | 'addressesOf' | 'changedHere' | 'replaces' | 'uploaded' | 'notTaken' | 'untold' | 'tellOf' | 'sentAs' | 'goesAs'>;
  /** The account whose keys go up, signed in or away for now; null with none. */
  account(): string | null;
  /** Reads the partition's connectors afresh, where they are kept elsewhere: the sidecar's, while the engine runs. */
  load?(partition: string): Promise<void>;
  /** All the partition's connectors as they were last read. */
  connectors(partition: string): readonly KeyedConnector[];
  /** The connector keys the cloud has for the partition, by name, as they were last read; null where that isn't known. */
  cloudKeys?(partition: string): ReadonlyMap<string, CloudKey> | null;
  /** Whether the key waits for a "Sync this Mac" to end (LocalAttach.holds). */
  held?(partition: string, credentialRef: string): Promise<boolean>;
  /** The cloud took the key: the connector keeps that (the store's `inCloud`), so it isn't sent again. */
  uploaded?(partition: string, credentialRef: string): void;
  /** Tells the person something, by its code. Whether a page that listens was there to tell it. */
  notice?(code: string, params: Record<string, string>): boolean;
  /** Our API refused the account's token. */
  tokenRejected(account: string): Promise<void>;
  log(event: string, fields?: LogFields): void;
}

const codeOf = (reply: ApiReply): string | null => (!!reply.body && typeof reply.body === 'object' && typeof (reply.body as { code?: unknown }).code === 'string' ? (reply.body as { code: string }).code : null);

/** When the cloud stored the key it just took, or null where it doesn't say. */
function savedAtOf(reply: ApiReply): CloudKey | null {
  const status = (reply.body as { toolCredentialStatus?: { savedAt?: unknown } | null } | null)?.toolCredentialStatus;
  return typeof status?.savedAt === 'string' && status.savedAt ? status.savedAt : null;
}

const keyOf = (partition: string, credentialRef: string) => `${partition}\n${credentialRef}`;

/**
 * A connector key's way to the cloud (I-9 rule 9, P-UA-41): this Mac's keys of the account's
 * connectors the cloud holds without one, and those the person typed again since the cloud took one,
 * go up sealed here with the cloud's sealing key, bound to the account and the key's name; this Mac
 * keeps its copy. A key sealed with a key that changed is sealed again once; one the cloud can't store
 * isn't tried again this session until it is another key; one the cloud can't take now waits for the
 * next run. Only the account's own connectors and keys are looked at, so nothing of a partition kept
 * apart ("Not now") leaves, nor a key the person didn't allow on this Mac for every address the
 * account's connectors would take it to (UA-663), and never a built-in tool's key. With it go the
 * addresses the person allowed it for, the only ones the cloud sends it to (UA-810), and which of the
 * cloud's keys it may take the place of (UA-890): the one this Mac knew of when it was typed. Where the
 * cloud has another by then, that one stays, this Mac keeps its own and the person is told. The sidecar never
 * sees a key value: with the engine on this runs in Electron, after each sync run that moved the
 * settings and whenever the vault changes.
 */
export class KeyUploader {
  /** The keys the cloud refused (KEY_SEALED_INVALID, or any other 4xx), each while it is that key: not sent again this session. */
  private readonly refused = new Map<string, () => boolean>();
  /** The keys the cloud took this session, until the next settings snapshot says so itself (`forget`). */
  private readonly sent = new Set<string>();
  /** What this Mac learnt of the cloud's keys since the list was read: the one it has now (null: not known which), while the list says what it `said` then. */
  private readonly since = new Map<string, { said: CloudKey | null; now: CloudKey | null }>();
  /** Each key as it was sealed last. The cloud takes the same one again as no other key, also after an answer that was lost. */
  private readonly sealed = new Map<string, { sealed: Sealed; same: HeldKey['same'] }>();
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: KeyUploaderDeps) {}

  /** A settings snapshot arrived: what it says about the cloud's keys is the truth again. */
  forget(partition: string): void {
    const its = keyOf(partition, '');
    for (const key of [...this.sent]) if (key.startsWith(its)) this.sent.delete(key);
    for (const [key, { said }] of [...this.since]) if (key.startsWith(its) && said !== this.said(partition, key.slice(its.length))) this.since.delete(key);
  }

  /** The cloud's key by that name as this Mac knows it now, or null where it doesn't know. */
  known(partition: string, credentialRef: string): CloudKey | null {
    const said = this.said(partition, credentialRef);
    const since = this.since.get(keyOf(partition, credentialRef));
    return since && since.said === said ? since.now : said;
  }

  private said(partition: string, credentialRef: string): CloudKey | null {
    const keys = this.deps.cloudKeys?.(partition);
    return keys ? keys.get(credentialRef) ?? NONE_STORED : null;
  }

  /** Whether the cloud has a key by that name for the account: this Mac's, or an older or another one. */
  cloudHasOne(partition: string, credentialRef: string): boolean {
    return this.connectorHasIt(partition, credentialRef) || (this.said(partition, credentialRef) ?? NONE_STORED) !== NONE_STORED;
  }

  /** Whether a connector of the account has a key by that name in the cloud: not where the cloud's is for other addresses than any of theirs. */
  private connectorHasIt(partition: string, credentialRef: string): boolean {
    return this.sent.has(keyOf(partition, credentialRef)) || this.deps.connectors(partition).some((c) => c.credentialRef === credentialRef && c.inCloud);
  }

  /** Whether the cloud has this Mac's key, or null where that can't be told. A key goes up sealed and never comes back down, so one that changed here since is only here. */
  cloudHasThis(partition: string, credentialRef: string): boolean | null {
    if (!this.cloudHasOne(partition, credentialRef)) return false;
    const changed = this.deps.keys.changedHere(partition, credentialRef);
    return changed === 'old' ? null : changed === null;
  }

  /** Whether the account's key goes up once the person always allows a connector of the account to take it to `origin`. One that is still being added counts as the account's. */
  followsLeave(partition: string, credentialRef: string, origin: string): boolean {
    const { keys, account, connectors } = this.deps;
    if (account() !== partition) return false;
    const goesTo: ConnectorKeys['goesTo'] = (p, ref, to) => (p === partition && ref === credentialRef && to === origin) || keys.goesTo(p, ref, to);
    return this.goesUp(partition, credentialRef, [...connectors(partition), { credentialRef, origins: [origin], synced: true, inCloud: false }], goesTo);
  }

  /** The names of the keys that go up now. */
  async due(partition: string): Promise<string[]> {
    await this.deps.load?.(partition);
    const connectors = this.deps.connectors(partition);
    return [...new Set(connectors.map((c) => c.credentialRef))].filter((ref) => this.goesUp(partition, ref, connectors));
  }

  /** One after the other: of two keys by one name, the later one is the one that stays in the cloud. */
  upload(partition: string): Promise<void> {
    const next = this.last.then(() => this.run(partition));
    this.last = next.catch(() => undefined);
    return next;
  }

  /** The one rule for what goes up. */
  private goesUp(partition: string, credentialRef: string, connectors: readonly KeyedConnector[], goesTo: ConnectorKeys['goesTo'] = (...of) => this.deps.keys.goesTo(...of)): boolean {
    const { keys } = this.deps;
    if (!credentialRef || BUILT_IN_TOOL_TYPES.has(credentialRef) || !keys.has(partition, credentialRef) || this.refused.get(keyOf(partition, credentialRef))?.()) return false;
    if (!connectors.some((c) => c.credentialRef === credentialRef && c.synced) || !mayLeave({ goesTo }, partition, credentialRef, connectors)) return false;
    const changed = keys.changedHere(partition, credentialRef);
    return changed === 'typed' || !(changed === null ? this.connectorHasIt(partition, credentialRef) : this.cloudHasOne(partition, credentialRef));
  }

  /** The cloud's key this one may take the place of, or null where this Mac can't say: it then goes up in the place of any. */
  private mayReplace(partition: string, credentialRef: string): CloudKey | null {
    const onlyWhereNone = this.deps.keys.changedHere(partition, credentialRef) !== 'typed';
    return this.deps.keys.replaces(partition, credentialRef) ?? (onlyWhereNone ? NONE_STORED : null);
  }

  private sealedWith(key: SealingKey, partition: string, credentialRef: string, { credentials, same }: HeldKey): Sealed {
    const last = this.sealed.get(keyOf(partition, credentialRef));
    const before = last?.same() ? last.sealed : this.deps.keys.sentAs(partition, credentialRef);
    const sealed = before?.keyId === key.keyId ? before : seal(credentials, key, partition, credentialRef);
    this.sealed.set(keyOf(partition, credentialRef), { sealed, same });
    this.deps.keys.goesAs(partition, credentialRef, sealed);
    return sealed;
  }

  /** Tells the person of the keys of the account in use the cloud kept another one of: later, while no page listens. */
  tell(): void {
    const { keys, notice, account } = this.deps;
    const partition = account();
    if (partition === null) return;
    for (const name of keys.untold(partition)) if (notice?.(KEY_CHANGED_MEANWHILE, { name })) keys.tellOf(partition, name, false);
  }

  private async run(partition: string): Promise<void> {
    this.tell();
    const due = await this.due(partition);
    if (!due.length) return;
    let sealing = await this.sealingKey(partition);
    if (!sealing) return;
    let uploaded = 0;
    for (const ref of due) {
      if (await this.deps.held?.(partition, ref)) continue;
      const held = await this.deps.keys.read(partition, ref);
      if (!held || !Object.keys(held.credentials).length) continue;
      await this.deps.load?.(partition);
      // What the others took while this one waited: another key, an address taken back, or the account.
      const stillGoes = () => this.deps.account() === partition && this.goesUp(partition, ref, this.deps.connectors(partition)) && held.unchanged();
      const [said, known] = [this.said(partition, ref), this.known(partition, ref)];
      let named: CloudKey | null = null;
      const send = (key: SealingKey) => storeForAddresses(key, this.deps.keys.addressesOf(partition, ref), async (addresses) => {
        if (!stillGoes()) return null;
        named = key.takesKnownSavedAt === true ? this.mayReplace(partition, ref) : null;
        return this.deps.client.storeSealed({
          toolType: ref, authType: KEY_AUTH_TYPE, sealed: this.sealedWith(key, partition, ref, held), ...(addresses && { addresses }), ...(named && { knownSavedAt: named }),
        }, partition);
      }, (answer) => refusedAddress(answer?.body));
      let reply = await send(sealing);
      if (reply?.status === 409 && codeOf(reply) === KEY_SEALING_KEY_CHANGED) {
        const fresh = await this.sealingKey(partition);
        if (!fresh) return;
        sealing = fresh;
        reply = await send(sealing);
      }
      if (!reply) {
        // Where nothing changed meanwhile, the cloud reaches none of its addresses.
        if (stillGoes()) this.refused.set(keyOf(partition, ref), held.same);
        continue;
      }
      if (reply.status === 200) {
        const savedAt = savedAtOf(reply);
        this.sent.add(keyOf(partition, ref));
        if (savedAt) this.since.set(keyOf(partition, ref), { said, now: savedAt });
        this.deps.keys.uploaded(partition, ref, held, savedAt, known);
        this.deps.uploaded?.(partition, ref);
        uploaded++;
        continue;
      }
      if (reply.status === 401) {
        await this.deps.tokenRejected(partition);
        throw new SyncError(SYNC_CODES.UNAUTHORIZED);
      }
      this.deps.log('connector key waits', { status: reply.status, code: codeOf(reply) ?? '' });
      if (reply.status === 409 && codeOf(reply) === KEY_CHANGED_MEANWHILE) {
        this.sent.add(keyOf(partition, ref));
        // The cloud's is another than the one that was named: the one this Mac knows of by now, or one it doesn't know.
        this.since.set(keyOf(partition, ref), { said, now: known === named ? null : known });
        // One typed on the way is this Mac's now, and gets an answer of its own.
        if (held.same()) {
          this.deps.keys.notTaken(partition, ref);
          this.tell();
        }
        continue;
      }
      if (refusedByAnOlderServer(reply, codeOf(reply), named !== null)) continue;
      if (reply.status >= 400 && reply.status < 500) {
        this.refused.set(keyOf(partition, ref), held.same);
        this.deps.keys.goesAs(partition, ref, null);
        continue;
      }
      break;
    }
    if (uploaded) this.deps.log('connector keys sealed to the cloud', { keys: uploaded });
  }

  /** The cloud's sealing key, or null (logged) when the cloud can't give one now. */
  private async sealingKey(account: string): Promise<SealingKey | null> {
    const reply = await this.deps.client.sealingKey(account);
    if (reply.status === 200 && isSealingKey(reply.body)) return reply.body;
    if (reply.status === 401) {
      await this.deps.tokenRejected(account);
      throw new SyncError(SYNC_CODES.UNAUTHORIZED);
    }
    this.deps.log('connector keys wait: no sealing key', { status: reply.status, code: codeOf(reply) ?? '' });
    return null;
  }
}

/**
 * Hears the sidecar's statuses and calls `upload` with the account after each run that went well. The
 * sidecar says so itself (`POST /host/sync-keys`) only after a run that moved the settings, and a key
 * that was typed while the account was away, or that the cloud couldn't take, waits for none.
 */
export function afterEachRun(upload: (account: string) => void): (status: { account: string | null; phase: string; lastSyncAt: string | null }) => void {
  let last: string | null = null;
  return ({ account, phase, lastSyncAt }) => {
    if (!account || phase !== 'idle' || !lastSyncAt || lastSyncAt === last) return;
    last = lastSyncAt;
    upload(account);
  };
}
