import { randomUUID } from 'crypto';
import type { ImportedConversation, IndexedEvent, Turn } from './model';

/** The most characters a handoff may have: it goes into the Build composer as the first prompt. */
export const HANDOFF_CAP = 12_000;
/** How long a built handoff waits in the box for the Build page to take it. */
export const HANDOFF_TTL_MS = 10 * 60_000;

const GOAL_CHARS = 600;
const TURN_CHARS = 1_500;
const COMMAND_CHARS = 120;
const MAX_FILES = 30;
const MAX_COMMANDS = 15;

export interface HandoffInput {
  conversation: ImportedConversation;
  vendorName: string;
  folderPath: string | null;
  turns: Turn[];
  events: IndexedEvent[];
}

/** The text clipped to `max` characters, with an ellipsis when something was cut. */
function clip(text: string, max: number): string {
  const line = text.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function dateOf(iso: string | null): string | null {
  if (!iso) return null;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 10);
}

function header({ conversation, vendorName, folderPath }: HandoffInput): string {
  const date = dateOf(conversation.endedAt) ?? dateOf(conversation.startedAt);
  const from = date ? ` from ${date}` : '';
  return `Continuing a ${vendorName} conversation${from} in ${folderPath ?? 'an unknown folder'}.`;
}

/** The files edited (deduped, in order) and the distinct commands run, as bullet lines. */
function whatWasDone(events: IndexedEvent[]): string[] {
  const files: string[] = [];
  const commands: string[] = [];
  for (const { event } of events) {
    if (event.type === 'file_edit') {
      if (!files.includes(event.path)) files.push(event.path);
    } else if (event.type === 'command' && event.status !== 'refused') {
      const command = clip(event.command.replace(/\s+/g, ' '), COMMAND_CHARS);
      if (command && !commands.includes(command)) commands.push(command);
    }
  }
  return [
    ...files.slice(0, MAX_FILES).map((file) => `- Edited ${file}`),
    ...commands.slice(0, MAX_COMMANDS).map((command) => `- Ran ${command}`),
  ];
}

const turnLine = (turn: Turn): string => `${turn.role === 'user' ? 'You' : 'Agent'}: ${clip(turn.text, TURN_CHARS)}`;

const section = (title: string, lines: string[]): string => [title, ...lines].join('\n');

/**
 * The text that opens a Build chat continuing an imported conversation: where it was, what was
 * asked, what the agent did, and the most recent turns, cut from the oldest first so the whole
 * stays within `cap`. The same input always gives the same text.
 */
export function buildHandoff(input: HandoffInput, cap = HANDOFF_CAP): string {
  const turns = [...input.turns].sort((a, b) => a.seq - b.seq).filter((turn) => turn.text.trim());
  const events = [...input.events].sort((a, b) => a.seq - b.seq);
  const firstUser = turns.find((turn) => turn.role === 'user');
  const lastAssistant = [...turns].reverse().find((turn) => turn.role === 'assistant');
  const done = whatWasDone(events);

  const fixed: string[] = [header(input)];
  if (firstUser) fixed.push(section('Goal:', [clip(firstUser.text, GOAL_CHARS)]));
  if (done.length) fixed.push(section('What was done:', done));
  const footer = 'Pick up from here.';
  const finalSection = lastAssistant ? section('Final answer:', [clip(lastAssistant.text, TURN_CHARS)]) : null;

  // Each part joins the others with a blank line.
  const sizeOf = (parts: string[]): number => parts.join('\n\n').length;
  const budget = cap - sizeOf([...fixed, footer]);

  // The newest turns first, while they fit beside everything else. Until the last assistant
  // turn is among them, room stays reserved for the Final answer section.
  const recent: string[] = [];
  let includesFinal = false;
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const line = turnLine(turn);
    const isFinal = turn === lastAssistant;
    const reserve = finalSection && !includesFinal && !isFinal ? finalSection.length + 2 : 0;
    // Two for the blank line before the section and one per line break after the title.
    const needed = 'Recent turns:'.length + 2 + used + line.length + 1 + reserve;
    if (needed > budget) break;
    recent.unshift(line);
    used += line.length + 1;
    if (isFinal) includesFinal = true;
  }

  const parts = [...fixed];
  if (recent.length) parts.push(section('Recent turns:', recent));
  if (finalSection && !includesFinal && sizeOf([...parts, finalSection, footer]) <= cap) parts.push(finalSection);
  parts.push(footer);
  const text = parts.join('\n\n');
  return text.length > cap ? text.slice(0, cap) : text;
}

interface BoxedHandoff {
  text: string;
  expiresAt: number;
}

/**
 * Built handoffs waiting for the Build page, each under a one-time token: the token goes in the
 * page's address, the text never does. A handoff is taken once, and not after ten minutes.
 */
export class HandoffBox {
  private readonly boxed = new Map<string, BoxedHandoff>();

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = HANDOFF_TTL_MS) {}

  put(text: string): string {
    this.expire();
    const token = randomUUID();
    this.boxed.set(token, { text, expiresAt: this.now() + this.ttlMs });
    return token;
  }

  take(token: string): string | null {
    this.expire();
    const entry = this.boxed.get(token);
    if (!entry) return null;
    this.boxed.delete(token);
    return entry.text;
  }

  get size(): number {
    this.expire();
    return this.boxed.size;
  }

  private expire(): void {
    const now = this.now();
    for (const [token, entry] of this.boxed) {
      if (entry.expiresAt <= now) this.boxed.delete(token);
    }
  }
}
