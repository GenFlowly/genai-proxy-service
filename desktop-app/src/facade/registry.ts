import type { Handler } from './types';

/**
 * The handlers the route table names, by name (`conversations.list`, `generate.stream`…). Handler
 * modules register theirs at start-up; a route whose name has no handler yet answers 501.
 */
export class HandlerRegistry {
  private readonly handlers = new Map<string, Handler>();

  register(name: string, handler: Handler): void {
    if (this.handlers.has(name)) throw new Error(`A handler is already registered as ${name}.`);
    this.handlers.set(name, handler);
  }

  registerAll(handlers: Record<string, Handler>): void {
    for (const [name, handler] of Object.entries(handlers)) this.register(name, handler);
  }

  get(name: string): Handler | undefined {
    return this.handlers.get(name);
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  names(): string[] {
    return [...this.handlers.keys()].sort();
  }
}
