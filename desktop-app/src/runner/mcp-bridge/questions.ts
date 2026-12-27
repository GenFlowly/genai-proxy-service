/** What the dialogs of the gates offer. */
export type Answer = 'once' | 'always' | 'deny';

/** How long a dialog waits for an answer before it is a refusal. */
export const ASK_MS = 5 * 60_000;

/**
 * After an agent's question was refused, how long the same one is refused without a dialog: a model
 * that tries again would open one after another.
 */
export const REFUSED_FOR_MS = 10 * 60_000;

/** What became of a question: allowed `already`, the person's answer, `away` when nobody is at this Mac, `before` when it was refused a moment ago, or null when nobody answered. */
export type Outcome = Answer | 'already' | 'away' | 'before' | null;

export interface QuestionsOptions {
  askMs?: number;
  /** Whether someone is at this Mac to answer; when nobody is, what isn't allowed always is refused at once. */
  attended?: () => boolean;
  now?: () => number;
}

export interface Question<Subject> {
  /** What is asked about. Two of the same wait for each other: one dialog at a time, and an Always for the first answers the second. */
  key: string;
  /** Whom a refusal holds for, or null where each asks for itself (a run, the person adding a connector). */
  refusalKey: string | null;
  /** Whose it is, for `forget`. */
  subject: Subject;
  /** Whether it is allowed: looked at as it is put, and again when its turn comes. */
  allowed(): boolean;
  /** The person said yes. Kept before the next one's turn, which looks at `allowed`. */
  allow(answer: 'once' | 'always'): void;
  ask(signal: AbortSignal): Promise<Answer | null>;
}

/**
 * The questions the gates of this folder put to the person (localApproval.ts, addressApproval.ts).
 * Each asker has a dialog of its own and gets its own answer: one that goes away closes its dialog
 * and nobody else's.
 */
export class Questions<Subject> {
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly refused = new Map<string, { subject: Subject; until: number }>();
  private readonly open = new Set<{ subject: Subject; dialog: AbortController }>();

  constructor(private readonly options: QuestionsOptions) {}

  async put(question: Question<Subject>, signal?: AbortSignal): Promise<Outcome> {
    if (signal?.aborted) return null;
    // Said at once where nothing is to be asked, whoever else has a dialog open about it.
    const now = this.unasked(question);
    if (now) return now;
    const { key, refusalKey, subject } = question;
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
      const answer = await askPerson((closed) => question.ask(closed), this.options.askMs ?? ASK_MS, ended);
      if (ended.aborted) return null;
      if (answer === 'once' || answer === 'always') question.allow(answer);
      else if (refusalKey !== null) this.refused.set(refusalKey, { subject, until: this.now() + REFUSED_FOR_MS });
      return answer;
    } finally {
      this.open.delete(asking);
      signal?.removeEventListener('abort', stop);
      done();
    }
  }

  /** Refuses every open and waiting question, and drops every refusal, about a subject that `gone` says is. */
  forget(gone: (subject: Subject) => boolean): void {
    for (const asking of this.open) if (gone(asking.subject)) asking.dialog.abort();
    for (const [key, { subject }] of this.refused) if (gone(subject)) this.refused.delete(key);
  }

  /** What becomes of the question without a dialog, or null when it has to be asked. */
  private unasked(question: Question<Subject>): 'already' | 'before' | 'away' | null {
    if (question.allowed()) return 'already';
    if (this.wasRefused(question.refusalKey)) return 'before';
    return this.options.attended && !this.options.attended() ? 'away' : null;
  }

  private wasRefused(key: string | null): boolean {
    const refusal = key === null ? undefined : this.refused.get(key);
    if (!refusal) return false;
    if (refusal.until > this.now()) return true;
    this.refused.delete(key!);
    return false;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

/** Waits for `promise`, or for `signal` if that comes first. */
function untilAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const go = () => {
      signal.removeEventListener('abort', go);
      resolve();
    };
    signal.addEventListener('abort', go, { once: true });
    if (signal.aborted) go();
    void promise.then(go, go);
  });
}

/** Puts one question to the person and waits at most `askMs`: null when they don't answer, `signal` aborts first, or the dialog fails or says anything else. */
async function askPerson(ask: (signal: AbortSignal) => Promise<Answer | null>, askMs: number, signal: AbortSignal): Promise<Answer | null> {
  const dialog = new AbortController();
  const close = () => dialog.abort();
  const timer = setTimeout(close, askMs);
  signal.addEventListener('abort', close, { once: true });
  try {
    const none = new Promise<null>((resolve) => dialog.signal.addEventListener('abort', () => resolve(null), { once: true }));
    const answer = await Promise.race([ask(dialog.signal).catch((): null => null), none]);
    return answer === 'once' || answer === 'always' || answer === 'deny' ? answer : null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', close);
  }
}
