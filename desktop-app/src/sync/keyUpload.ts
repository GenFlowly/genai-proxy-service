import { BUILT_IN_TOOL_TYPES, type ConnectorKeys, type KeyUser, mayLeave } from '../connectors/keys';
import { isSealingKey, seal, type SealingKey } from '../connectors/sealing';
import type { ApiReply } from '../runner/api';
import type { LogFields } from '../runner/log';
import type { SyncClient } from './syncClient';
import { SYNC_CODES, SyncError } from './syncError';

/** The auth type a connector's key goes up as, the one the pages save it with. */
const KEY_AUTH_TYPE = 'api_key';
/** The cloud's answer to a key sealed with a sealing key that isn't the current one: seal it again with the new one. */
const KEY_SEALING_KEY_CHANGED = 'KEY_SEALING_KEY_CHANGED';

/** A connector of the account as the uploader needs it: the key it uses and where it takes it, and whether the key is due (the server has the connector, and no key for it). */
export interface KeyedConnector extends KeyUser {
  due: boolean;
}

export interface KeyUploaderDeps {
  client: Pick<SyncClient, 'sealingKey' | 'storeSealed'>;
  keys: Pick<ConnectorKeys, 'read' | 'has' | 'goesTo'>;
  /** All the account's connectors: the Build store's, or the sidecar's while the engine runs. */
  connectors(partition: string): Promise<KeyedConnector[]>;
  /** The cloud took the key: the connector keeps that (the store's `inCloud`), so it isn't sent again. */
  uploaded?(partition: string, credentialRef: string): void;
  /** Our API refused the token. */
  tokenRejected(): Promise<void>;
  log(event: string, fields?: LogFields): void;
}

const codeOf = (reply: ApiReply): string | null => (!!reply.body && typeof reply.body === 'object' && typeof (reply.body as { code?: unknown }).code === 'string' ? (reply.body as { code: string }).code : null);

/**
 * A connector key's way to the cloud (I-9 rule 9, P-UA-41): this Mac's keys of the account's
 * connectors the cloud holds without one go up sealed here with the cloud's sealing key, bound to
 * the account and the key's name; this Mac keeps its copy. A key sealed with a key that changed is
 * sealed again once; one the cloud can't store isn't tried again this session; one the cloud can't
 * take now waits for the next run. Only the account's own connectors and keys are looked at, so
 * nothing of a partition kept apart ("Not now") leaves, nor a key the person didn't allow on this Mac
 * for every address the account's connectors would take it to (UA-663), and never a built-in tool's
 * key. The sidecar never
 * sees a key value: with the engine on this runs in Electron, after each sync run that moved the
 * settings and whenever the vault changes.
 */
export class KeyUploader {
  /** The keys the cloud refused (KEY_SEALED_INVALID, or any other 4xx): not sent again this session. */
  private readonly refused = new Set<string>();
  /** The keys the cloud took this session, until the next settings snapshot says so itself (`forget`). */
  private readonly sent = new Set<string>();

  constructor(private readonly deps: KeyUploaderDeps) {}

  /** A settings snapshot arrived: what it says about the cloud's keys is the truth again. */
  forget(partition: string): void {
    for (const key of [...this.sent]) if (key.startsWith(`${partition}\n`)) this.sent.delete(key);
  }

  /** Whether the cloud took the key since its last settings snapshot. */
  took(partition: string, credentialRef: string): boolean {
    return this.sent.has(`${partition}\n${credentialRef}`);
  }

  /** The names of the keys this Mac holds for the partition's connectors the cloud lacks one for. */
  async due(partition: string): Promise<string[]> {
    const connectors = await this.deps.connectors(partition);
    const refs = new Set(connectors.filter((c) => c.due).map((c) => c.credentialRef));
    return [...refs].filter((ref) => ref && !BUILT_IN_TOOL_TYPES.has(ref) && this.deps.keys.has(partition, ref) && mayLeave(this.deps.keys, partition, ref, connectors)
      && !this.refused.has(`${partition}\n${ref}`) && !this.sent.has(`${partition}\n${ref}`));
  }

  async upload(partition: string): Promise<void> {
    const due = await this.due(partition);
    if (!due.length) return;
    let sealing = await this.sealingKey();
    if (!sealing) return;
    let uploaded = 0;
    for (const ref of due) {
      const held = await this.deps.keys.read(partition, ref);
      if (!held || !Object.keys(held.credentials).length) continue;
      const { credentials } = held;
      // What the others took while this one waited: another key, or an address taken back.
      if (!mayLeave(this.deps.keys, partition, ref, await this.deps.connectors(partition)) || !held.unchanged()) continue;
      const send = (key: SealingKey) => this.deps.client.storeSealed({ toolType: ref, authType: KEY_AUTH_TYPE, sealed: seal(credentials, key, partition, ref) });
      let reply = await send(sealing);
      if (reply.status === 409 && codeOf(reply) === KEY_SEALING_KEY_CHANGED) {
        const fresh = await this.sealingKey();
        if (!fresh) return;
        sealing = fresh;
        if (!held.unchanged()) continue;
        reply = await send(sealing);
      }
      if (reply.status === 200) {
        this.sent.add(`${partition}\n${ref}`);
        this.deps.uploaded?.(partition, ref);
        uploaded++;
        continue;
      }
      if (reply.status === 401) {
        await this.deps.tokenRejected();
        throw new SyncError(SYNC_CODES.UNAUTHORIZED);
      }
      this.deps.log('connector key waits', { status: reply.status, code: codeOf(reply) ?? '' });
      if (reply.status >= 400 && reply.status < 500) {
        this.refused.add(`${partition}\n${ref}`);
        continue;
      }
      break;
    }
    if (uploaded) this.deps.log('connector keys sealed to the cloud', { keys: uploaded });
  }

  /** The cloud's sealing key, or null (logged) when the cloud can't give one now. */
  private async sealingKey(): Promise<SealingKey | null> {
    const reply = await this.deps.client.sealingKey();
    if (reply.status === 200 && isSealingKey(reply.body)) return reply.body;
    if (reply.status === 401) {
      await this.deps.tokenRejected();
      throw new SyncError(SYNC_CODES.UNAUTHORIZED);
    }
    this.deps.log('connector keys wait: no sealing key', { status: reply.status, code: codeOf(reply) ?? '' });
    return null;
  }
}
