import fs from 'fs';
import os from 'os';
import path from 'path';
import { AddressApprovalRequest, ConnectorAddressApprovals, ConnectorAddressGate } from '../../src/runner/mcp-bridge/addressApproval';
import type { LocalServerAnswer } from '../../src/runner/mcp-bridge/localApproval';

/** A dialog's answer: given at once, or once a promise of it is kept, however late. */
type Given = LocalServerAnswer | null | Promise<LocalServerAnswer | null>;

/** A real gate over a throwaway approvals file, whose dialog gives `answers` in turn (the last one again and again) and keeps what it was asked, with the signal that closes it. */
export function addressGate(answers: Given[] = ['deny'], attended = true): { gate: ConnectorAddressGate; asked: AddressApprovalRequest[]; closed: AbortSignal[]; approvals: ConnectorAddressApprovals; file: string } {
  const asked: AddressApprovalRequest[] = [];
  const closed: AbortSignal[] = [];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'address-approvals-')), 'approvals.json');
  const approvals = new ConnectorAddressApprovals(file);
  const gate = new ConnectorAddressGate({
    approvals,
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
