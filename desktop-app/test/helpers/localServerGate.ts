import fs from 'fs';
import os from 'os';
import path from 'path';
import { LocalServerAnswer, LocalServerApprovalRequest, LocalServerApprovals, LocalServerGate } from '../../src/runner/mcp-bridge/localApproval';

/**
 * A real gate over a throwaway approvals file, whose dialog answers `answer` and keeps what it was
 * asked: for tests whose subject is not the approval itself.
 */
export function answeringGate(answer: LocalServerAnswer | null = 'once'): { gate: LocalServerGate; asked: LocalServerApprovalRequest[]; approvals: LocalServerApprovals; file: string } {
  const asked: LocalServerApprovalRequest[] = [];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-approvals-')), 'approvals.json');
  const approvals = new LocalServerApprovals(file);
  const gate = new LocalServerGate({
    approvals,
    ask: async (request, _signal, shown) => {
      asked.push(request);
      shown();
      return answer;
    },
    log: () => undefined,
  });
  return { gate, asked, approvals, file };
}
