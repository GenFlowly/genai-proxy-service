import fs from 'fs';
import os from 'os';
import path from 'path';

/** A fake home folder for the readers' tests, removed by `cleanup`. */
export class TestHome {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-conn-')));

  file(relative: string, content: string | object): string {
    const target = path.join(this.root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    return target;
  }

  dir(relative: string): string {
    const target = path.join(this.root, relative);
    fs.mkdirSync(target, { recursive: true });
    return target;
  }

  /** A stand-in for an agent's binary: a shell script. */
  script(name: string, body: string): string {
    const target = this.file(path.join('bin', name), `#!/bin/sh\n${body}\n`);
    fs.chmodSync(target, 0o755);
    return target;
  }

  cleanup(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

/** A value planted in a fixture, which must appear nowhere in what the readers give back. */
export const PLANTED_SECRET = 'glsa_PLANTED_VALUE_never_shown_0123456789';
