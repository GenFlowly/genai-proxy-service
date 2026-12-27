/** What the dialogs of the gates offer. */
export type Answer = 'once' | 'always' | 'deny';

/** How long a dialog waits for an answer, from when it comes up, before it is a refusal. */
export const ASK_MS = 5 * 60_000;

/**
 * After the person chose Deny for an agent, how long the same question is refused without a dialog:
 * a model that tries again would open one after another. A dialog that was closed, or that nobody
 * answered, is no Deny.
 */
export const DENIED_FOR_MS = 10 * 60_000;

/** Whose question it is, for the dialog: the run's agent and step, and the folder it works in. */
export interface AskedBy {
  agentName: string | null;
  stepName: string | null;
  folder?: string | null;
}

/** What is asked about is longer than a dialog can show: nobody can read it, so nobody can allow it. */
export class TooLongToShow extends Error {
  constructor() {
    super('Too long to show in a dialog.');
  }
}

/** Why a question was refused, where the asker can say more than no: a Deny that holds `until` then, or one too long to show. */
export type Refused = { why: 'denied'; until: Date } | { why: 'too long' };

/** For the agent, whose person said no: until when that holds and where they can take it back. */
export function deniedText(what: string, until: Date): string {
  const time = until.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return `The person at this Mac chose Deny for ${what}, so they aren't asked about it again until ${time}. They can choose "Ask again" in Settings › Connectors on this Mac before then.`;
}

/** Opens the dialog; `shown` is called once it is up, since it may have to wait for another one. */
export type Ask<Request> = (request: Request, signal: AbortSignal, shown: () => void) => Promise<Answer | null>;

/** What a gate is told about a question besides what it is about. */
export interface AskOptions {
  /** Aborted when the asker goes away. */
  signal?: AbortSignal;
  by?: AskedBy;
  refused?: (why: Refused) => void;
}

/** What became of a question: allowed `already`, the person's answer, `away` when nobody is at this Mac, `denied before`, `too long`, or null when nobody answered. */
export type Outcome = Answer | 'already' | 'away' | 'denied before' | 'too long' | null;

/** How the log says a question ended without a yes. */
export function refusal(outcome: Exclude<Outcome, 'once' | 'always' | 'already'>): string {
  return outcome === 'away' ? 'nobody here' : outcome ?? 'none';
}

export interface QuestionsOptions {
  askMs?: number;
  /** Whether someone is at this Mac to answer; when nobody is, what isn't allowed always is refused at once. */
  attended?: () => boolean;
  now?: () => number;
}

export interface Question<Subject> {
  /** What is asked about. Two of the same wait for each other: one dialog at a time, and an Always for the first answers the second. */
  key: string;
  /** What a Deny holds for, or null where each asks for itself (a run, the person adding a connector). */
  denialKey: string | null;
  /** Whose it is, for `forget`. */
  subject: Subject;
  /** Whether it is allowed: looked at as it is put, and again when its turn comes. */
  allowed(): boolean;
  /** The person said yes. Kept before the next one's turn, which looks at `allowed`. */
  allow(answer: 'once' | 'always'): void;
  ask(signal: AbortSignal, shown: () => void): Promise<Answer | null>;
  refused?: (why: Refused) => void;
}

/**
 * The questions the gates of this folder put to the person (localApproval.ts, addressApproval.ts).
 * Each asker has a dialog of its own and gets its own answer: one that goes away closes its dialog
 * and nobody else's.
 */
export class Questions<Subject> {
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly denied = new Map<string, { subject: Subject; until: number }>();
  private readonly open = new Set<{ subject: Subject; dialog: AbortController }>();

  constructor(private readonly options: QuestionsOptions) {}

  async put(question: Question<Subject>, signal?: AbortSignal): Promise<Outcome> {
    if (signal?.aborted) return null;
    // Said at once where nothing is to be asked, whoever else has a dialog open about it.
    const now = this.unasked(question);
    if (now) return now;
    const { key, denialKey, subject } = question;
    // Aborted when the asker goes away, or when what it asks about is forgotten, in line or with its dialog open.
    const asking = { subject, dialog: new AbortController() };
    const stop = () => asking.dialog.abort();
    const { signal: ended } = asking.dialog;
    signal?.addEventListener('abort', stop, { once: true });
    this.open.add(asking);
    const before = this.turns.get(key);
    let done: () => void = () => undefined;
    const turn = Promise.all([before, new Promise<void>((resolve) => { done = resolve; })]);
    this.turns.set(key, turn);
    // Over once all before it are: one that left the line early is not its end.
    void turn.then(() => { if (this.turns.get(key) === turn) this.turns.delete(key); });
    try {
      if (before) await untilAborted(before, ended);
      if (ended.aborted) return null;
      const since = this.unasked(question);
      if (since) return since;
      const answer = await askPerson((closed, shown) => question.ask(closed, shown), this.options.askMs ?? ASK_MS, ended);
      if (ended.aborted) return null;
      if (answer === 'once' || answer === 'always') question.allow(answer);
      else if (answer === 'too long') question.refused?.({ why: 'too long' });
      else if (answer === 'deny' && denialKey !== null) {
        const until = this.now() + DENIED_FOR_MS;
        this.denied.set(denialKey, { subject, until });
        question.refused?.({ why: 'denied', until: new Date(until) });
      }
      return answer;
    } finally {
      this.open.delete(asking);
      signal?.removeEventListener('abort', stop);
      done();
    }
  }

  /** Refuses every open and waiting question, and drops every Deny, about a subject that `gone` says is. */
  forget(gone: (subject: Subject) => boolean): void {
    for (const asking of this.open) if (gone(asking.subject)) asking.dialog.abort();
    this.askAgain(gone);
  }

  /** The Denies that hold now, with when each ends. */
  denials(): { subject: Subject; until: Date }[] {
    return [...this.denied].filter(([key]) => this.deniedUntil(key)).map(([, { subject, until }]) => ({ subject, until: new Date(until) }));
  }

  /** The person took a Deny back: the next question of an agent about that subject opens a dialog again. */
  askAgain(about: (subject: Subject) => boolean): boolean {
    const keys = [...this.denied].filter(([, { subject }]) => about(subject)).map(([key]) => key);
    for (const key of keys) this.denied.delete(key);
    return keys.length > 0;
  }

  /** What becomes of the question without a dialog, or null when it has to be asked. */
  private unasked(question: Question<Subject>): 'already' | 'denied before' | 'away' | null {
    if (question.allowed()) return 'already';
    const until = question.denialKey === null ? null : this.deniedUntil(question.denialKey);
    if (until) {
      question.refused?.({ why: 'denied', until });
      return 'denied before';
    }
    return this.options.attended && !this.options.attended() ? 'away' : null;
  }

  private deniedUntil(key: string): Date | null {
    const denial = this.denied.get(key);
    if (!denial) return null;
    if (denial.until > this.now()) return new Date(denial.until);
    this.denied.delete(key);
    return null;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

/** Waits for `promise`, or for `signal` if that comes first. */
export function untilAborted(promise: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const go = () => {
      signal?.removeEventListener('abort', go);
      resolve();
    };
    signal?.addEventListener('abort', go, { once: true });
    if (signal?.aborted) go();
    void promise.then(go, go);
  });
}

/** Puts one question to the person and waits at most `askMs` from when its dialog came up: null when they don't answer, `signal` aborts first, or the dialog fails or says anything else. */
async function askPerson(ask: Question<never>['ask'], askMs: number, signal: AbortSignal): Promise<Answer | 'too long' | null> {
  const dialog = new AbortController();
  const close = () => dialog.abort();
  let timer: NodeJS.Timeout | undefined;
  signal.addEventListener('abort', close, { once: true });
  try {
    const none = new Promise<null>((resolve) => dialog.signal.addEventListener('abort', () => resolve(null), { once: true }));
    const asked = ask(dialog.signal, () => { timer ??= setTimeout(close, askMs); });
    const answer = await Promise.race([asked.catch((error: unknown) => (error instanceof TooLongToShow ? 'too long' as const : null)), none]);
    return answer === 'once' || answer === 'always' || answer === 'deny' || answer === 'too long' ? answer : null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', close);
  }
}
