import { callFailure, ConnectorCaller } from '../connectors/caller';
import type { HeldConnectors } from '../connectors/held';
import { ADDRESS_DENIED, ConnectorCallError, type Permit, type RemoteOptions } from '../connectors/mcpRemote';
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
  connectors: Pick<HeldConnectors, 'credentials'>;
  addressGate: Pick<ConnectorAddressGate, 'allow'>;
  remote: RemoteOptions;
  fetch: FetchDeps;
  /** Hears every key read, for the log's scrub list. */
  kept(value: string): void;
}

const said = (text: string, isError: boolean): McpCallResult => ({ content: [{ type: 'text', text }], isError });

/**
 * A Chat agent's call to a remote connector of its partition (UA-832). The sidecar names the
 * connector, one of its approved tools and the arguments, nothing else: the address, the headers and
 * the key are the saved connector's, put together here, and the call goes to that address alone. A
 * server on a private network is put to the person first (UA-801); an API's address there is always
 * refused. The key stays here: it is never in the answer, one that quotes it included.
 */
export function connectorCalls(deps: ConnectorCallsDeps): McpPort['connector'] {
  const { items, connectors, addressGate } = deps;
  return async (partition, id, tool, args, { caller: waiting, by } = {}) => {
    await items.load(partition);
    const connector = items.connector(partition, id);
    if (!connector) return null;
    let secrets: string[] = [];
    let denied: Date | null = null;
    const permit: Permit = (server) => addressGate.allow(
      { ...server, partition, connectorId: connector.id, name: connector.label, credentialRef: connector.credentialRef }, 'agent',
      { signal: waiting, by, refused: (refused) => { if (refused.why === 'denied') denied = refused.until; } },
    ).then((allowed) => {
      if (denied) throw new ConnectorCallError(ADDRESS_DENIED, { address: server.origin });
      return allowed;
    });
    const caller = new ConnectorCaller(connector, {
      credentials: async () => {
        const credentials = await connectors.credentials(connector);
        secrets = Object.values(credentials ?? {});
        secrets.forEach((value) => deps.kept(value));
        // Finding the key, or the person's answer, can take longer than the sidecar waits: a call nobody waits for isn't made.
        waiting?.throwIfAborted();
        return credentials;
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
      if (error instanceof ConnectorCallError && error.code === ADDRESS_DENIED && denied) return said(deniedText(error.params.address, denied), true);
      return said(callFailure(error, connector.label, tool).text, true);
    } finally {
      await caller.close();
    }
  };
}
