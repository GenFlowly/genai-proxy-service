import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RunnerIdStore {
  read(): string | null;
  write(id: string): void;
}

/** The runner id lives in the app's user data folder, so it survives restarts and updates. */
export function fileRunnerIdStore(filePath: string, fsImpl: Pick<typeof fs, 'readFileSync' | 'writeFileSync' | 'mkdirSync' | 'renameSync'> = fs): RunnerIdStore {
  return {
    read() {
      try {
        const parsed = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
        return typeof parsed?.runnerId === 'string' ? parsed.runnerId : null;
      } catch {
        return null;
      }
    },
    write(id) {
      fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
      const temporary = `${filePath}.tmp`;
      fsImpl.writeFileSync(temporary, JSON.stringify({ runnerId: id }), 'utf8');
      fsImpl.renameSync(temporary, filePath);
    },
  };
}

/** The stored id, or a fresh one when there is none or it was damaged. */
export function getOrCreateRunnerId(store: RunnerIdStore, newId: () => string = randomUUID): string {
  const stored = store.read();
  if (stored && UUID.test(stored)) return stored.toLowerCase();
  const fresh = newId().toLowerCase();
  store.write(fresh);
  return fresh;
}
