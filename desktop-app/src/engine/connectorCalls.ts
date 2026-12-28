import { callFailure, ConnectorCaller } from '../connectors/caller';
import type { HeldConnectors } from '../connectors/held';
import { ADDRESS_DENIED, ConnectorCallError, KEY_DENIED, type Permit, type RemoteOptions } from '../connectors/mcpRemote';
import type { FetchDeps } from '../connectors/safeClient';
import type { ConnectorAddressGate } from '../runner/mcp-bridge/addressApproval';
import { MAX_CONNECTOR_ARGUMENT_CHARS, MAX_CONNECTOR_RESULT_CHARS } from '../runner/mcp-bridge/host';
import { deniedText } from '../runner/mcp-bridge/questions';
import { scrubbed } from './gateway';
import type { McpCallResult, McpPort } from './hostServer';
import type { ItemSource } from './items';

export interface ConnectorCallsDeps {
  /** The engine's item layer, loaded before each call. */
  items: Pick<ItemSource, 'load' | 'connector'>;
  connectors: Pick<HeldConnectors, 'holdsKey' | 'key'>;
  addressGate: Pick<ConnectorAddressGate, 'allow'>;
  remote: RemoteOptions;
  fetch: FetchDeps;
  /** Whether the app works for the partition at this moment: This Mac's own, or that of the account in use. */
  inUse(partition: string): boolean;
  /** Hears every key read, for the log's scrub list. */
  kept(value: string): void;
}

/** A Deny that still holds, in words for the model. */
const DENIED_WORDS: Readonly<Record<string, (address: string) => string>> = {
  [ADDRESS_DENIED]: (address) => address,
  [KEY_DENIED]: (address) => `sending this connector's key to ${address}`,
};

const said = (text: string, isError: boolean): McpCallResult => ({ content: [{ type: 'text', text }], isError });

/**
 * A Chat agent's call to a remote connector of its partition (UA-832). The sidecar names the
 * connector, one of its approved tools and the arguments, nothing else: the address, the headers and
 * the key are the saved connector's, put together here, and the call goes to that address alone. A
 * server on a private network is put to the person first (UA-801); an API's address there is always
 * refused. So is a key they never allowed to go to the address, and one that changed since the call
 * began isn't sent (UA-663). The key stays here: it is never in the answer, one that quotes it
 * included. An account's connector is called while that account is the one in use, which is asked
 * again in the moment before anything is sent (UA-840).
 */
export function connectorCalls(deps: ConnectorCallsDeps): McpPort['connector'] {
  const { items, connectors, addressGate } = deps;
  return async (partition, id, tool, args, { caller: waiting, by } = {}) => {
    await items.load(partition);
    const connector = items.connector(partition, id);
    if (!connector) return null;
    const signedOut = () => (deps.inUse(partition) ? null : said(`${connector.label} wasn't called: the app is no longer signed in to the account it belongs to.`, true));
    const left = signedOut();
    if (left) return left;
    let secrets: string[] = [];
    const permit: Permit = async (server) => {
      let until = '';
      const allowed = await addressGate.allow(
        { ...server, partition, connectorId: connector.id, name: connector.label, credentialRef: connector.credentialRef }, 'agent',
        { signal: waiting, by, refused: (refused) => { if (refused.why === 'denied') until = refused.until.toISOString(); } },
      );
      if (until) throw new ConnectorCallError(server.isPublic ? KEY_DENIED : ADDRESS_DENIED, { address: server.origin, until });
      // Finding the key, or the person's answer, can take longer than the sidecar waits: a call nobody waits for isn't made.
      waiting?.throwIfAborted();
      return allowed;
    };
    const caller = new ConnectorCaller(connector, {
      key: async () => {
        // A built-in tool's key is no connector's.
        const key = connectors.holdsKey(connector) ? await connectors.key(connector) : null;
        secrets = Object.values(key?.credentials ?? {});
        secrets.forEach((value) => deps.kept(value));
        return key && { ...key, unchanged: () => deps.inUse(partition) && key.unchanged() };
      },
      permit,
      remote: { ...deps.remote, signal: waiting },
      fetch: deps.fetch,
    });
    if (!caller.has(tool)) return said(`${connector.label} has no tool named ${tool}.`, true);
    if (JSON.stringify(args).length > MAX_CONNECTOR_ARGUMENT_CHARS) return said(`The arguments to ${tool} are over ${MAX_CONNECTOR_ARGUMENT_CHARS} characters.`, true);
    try {
      const answer = await caller.call(tool, args);
      const text = scrubbed(answer.text, secrets);
      return said(text.length > MAX_CONNECTOR_RESULT_CHARS ? `${text.slice(0, MAX_CONNECTOR_RESULT_CHARS)}\n\n[truncated]` : text, answer.isError);
    } catch (error) {
      const gone = signedOut();
      if (gone) return gone;
      const denied = error instanceof ConnectorCallError && DENIED_WORDS[error.code];
      if (denied) return said(deniedText(denied(error.params.address), new Date(error.params.until)), true);
      return said(callFailure(error, connector.label, tool).text, true);
    } finally {
      await caller.close();
    }
  };
}
