import fs from 'fs';
import os from 'os';
import path from 'path';
import { AddressApprovalRequest, AddressGateOptions, ConnectorAddressApprovals, ConnectorAddressGate } from '../../src/runner/mcp-bridge/addressApproval';
import type { LocalServerAnswer } from '../../src/runner/mcp-bridge/localApproval';

/** A dialog's answer: given at once, or once a promise of it is kept, however late. */
type Given = LocalServerAnswer | null | Promise<LocalServerAnswer | null>;

/** Where each key may go, kept in memory: for a test whose keys are beside the point. */
export function keyAddresses(): AddressGateOptions['keys'] {
  const allowed = new Set<string>();
  const entry = (...of: string[]) => JSON.stringify(of);
  return {
    goesTo: (partition, credentialRef, origin) => allowed.has(entry(partition, credentialRef, origin)),
    addressesOf: (partition, credentialRef) => [...allowed].map((of) => JSON.parse(of) as string[]).filter(([p, ref]) => p === partition && ref === credentialRef).map(([, , origin]) => origin),
    allow: (partition, credentialRef, origin) => { allowed.add(entry(partition, credentialRef, origin)); },
    takeBack: (partition, credentialRef, origin) => { allowed.delete(entry(partition, credentialRef, origin)); },
  };
}

/** A real gate over a throwaway approvals file, whose dialog gives `answers` in turn (the last one again and again) and keeps what it was asked, with the signal that closes it. */
export function addressGate(answers: Given[] = ['deny'], attended = true, keys = keyAddresses(), goesUp: AddressGateOptions['goesUp'] = () => false): { gate: ConnectorAddressGate; asked: AddressApprovalRequest[]; closed: AbortSignal[]; approvals: ConnectorAddressApprovals; file: string } {
  const asked: AddressApprovalRequest[] = [];
  const closed: AbortSignal[] = [];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'address-approvals-')), 'approvals.json');
  const approvals = new ConnectorAddressApprovals(file);
  const gate = new ConnectorAddressGate({
    approvals,
    keys,
    goesUp,
    attended: () => attended,
    ask: async (request, signal, shown) => {
      asked.push(request);
      closed.push(signal);
      shown();
      return answers.length > 1 ? answers.shift()! : answers[0];
    },
    log: () => undefined,
  });
  return { gate, asked, closed, approvals, file };
}
