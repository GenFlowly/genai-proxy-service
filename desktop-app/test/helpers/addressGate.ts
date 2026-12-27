import fs from 'fs';
import os from 'os';
import path from 'path';
import { AddressApprovalRequest, ConnectorAddressApprovals, ConnectorAddressGate } from '../../src/runner/mcp-bridge/addressApproval';
import type { LocalServerAnswer } from '../../src/runner/mcp-bridge/localApproval';

/** A real gate over a throwaway approvals file, whose dialog gives `answers` in turn (the last one again and again) and keeps what it was asked. */
export function addressGate(answers: (LocalServerAnswer | null)[] = ['deny'], attended = true): { gate: ConnectorAddressGate; asked: AddressApprovalRequest[]; approvals: ConnectorAddressApprovals; file: string } {
  const asked: AddressApprovalRequest[] = [];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'address-approvals-')), 'approvals.json');
  const approvals = new ConnectorAddressApprovals(file);
  const gate = new ConnectorAddressGate({
    approvals,
    attended: () => attended,
    ask: async (request, _signal, shown) => {
      asked.push(request);
      shown();
      return answers.length > 1 ? answers.shift()! : answers[0];
    },
    log: () => undefined,
  });
  return { gate, asked, approvals, file };
}
