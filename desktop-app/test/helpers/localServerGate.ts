import fs from 'fs';
import os from 'os';
import path from 'path';
import { LocalServerAnswer, LocalServerApprovalRequest, LocalServerApprovals, LocalServerGate } from '../../src/runner/mcp-bridge/localApproval';

/**
 * A real gate over a throwaway approvals file, whose dialog answers `answer`, at once or once the
 * promise of it is kept, and keeps what it was asked, with the signal that closes it: for tests whose
 * subject is not the approval itself.
 */
export function answeringGate(answer: LocalServerAnswer | null | Promise<LocalServerAnswer | null> = 'once'): { gate: LocalServerGate; asked: LocalServerApprovalRequest[]; closed: AbortSignal[]; approvals: LocalServerApprovals; file: string } {
  const asked: LocalServerApprovalRequest[] = [];
  const closed: AbortSignal[] = [];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-approvals-')), 'approvals.json');
  const approvals = new LocalServerApprovals(file);
  const gate = new LocalServerGate({
    approvals,
    ask: async (request, signal, shown) => {
      asked.push(request);
      closed.push(signal);
      shown();
      return answer;
    },
    log: () => undefined,
  });
  return { gate, asked, closed, approvals, file };
}
