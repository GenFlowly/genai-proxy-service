import type { AgentEvent, RunResult } from '../adapters/types';

/** Turns a review pass may take: enough to read a few files and write a note or two. */
export const REVIEW_MAX_TURNS = 12;
const TASK_CHARS = 2_000;
const ANSWER_CHARS = 3_000;
const COMMAND_CHARS = 120;
const MAX_FILES = 30;
const MAX_COMMANDS = 15;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** What the run did, as bullet lines: the files it edited and the commands it ran. */
export function whatHappened(events: AgentEvent[]): string[] {
  const files: string[] = [];
  const commands: string[] = [];
  for (const event of events) {
    if (event.type === 'file_edit') {
      if (!files.includes(event.path)) files.push(event.path);
    } else if (event.type === 'command' && event.status !== 'refused') {
      const command = clip(event.command.replace(/\s+/g, ' '), COMMAND_CHARS);
      if (command && !commands.includes(command)) commands.push(command);
    }
  }
  return [...files.slice(0, MAX_FILES).map((file) => `- Edited ${file}`), ...commands.slice(0, MAX_COMMANDS).map((command) => `- Ran ${command}`)];
}

/**
 * The prompt of a review pass (UA-404): the same coding agent, right after a run, looks at what
 * was asked and done and keeps what will matter next time in the folder's learned notes. The
 * existing notes are in its context pack, so it adds to them instead of repeating them.
 */
export function reviewPrompt(input: { task: string; result: RunResult; events: AgentEvent[] }): string {
  const done = whatHappened(input.events);
  const answer = (input.result.finalAnswer ?? '').trim();
  return [
    'You just finished a coding run in this folder. Review it and keep notes for next time.',
    `The task was:\n${clip(input.task.trim(), TASK_CHARS)}`,
    done.length ? `What was done:\n${done.join('\n')}` : 'Nothing was edited and no command ran.',
    answer ? `The final answer was:\n${clip(answer, ANSWER_CHARS)}` : null,
    'Keep at most three short notes in your notes folder about what will still be true and useful next time in this folder: how things are set up, what to run, what went wrong and why, decisions taken. Skip what your existing notes already say. Do not change any other file, do not run commands, and write nothing when there is nothing worth keeping. End with one line per note kept, or "Nothing worth keeping."',
  ].filter(Boolean).join('\n\n');
}
