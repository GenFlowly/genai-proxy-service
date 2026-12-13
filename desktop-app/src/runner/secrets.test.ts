import fs from 'fs';
import os from 'os';
import path from 'path';
import { KEYCHAIN_SERVICE, KeychainSecrets, MemorySecrets } from './secrets';

/** A stand-in for `security`: it records its arguments and stdin, and answers a find with a stored value. */
function fakeSecurity() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-'));
  const bin = path.join(dir, 'security');
  fs.writeFileSync(bin, `#!/bin/sh
echo "$@" >> "${dir}/argv"
input=$(cat)
printf '%s\\n' "$input" >> "${dir}/stdin"
case "$input" in
  find-generic-password*MISSING*) exit 0 ;;
  find-generic-password*) printf 'va"l ue\\n' ;;
esac
`, { mode: 0o755 });
  return { bin, read: (name: string) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : '') };
}

describe('KeychainSecrets', () => {
  it('passes a secret on stdin, never as an argument, quoted for security -i', async () => {
    const fake = fakeSecurity();
    await new KeychainSecrets(fake.bin).set('lms_1', 'GITHUB_TOKEN', 'ghp_"quoted\\value');
    expect(fake.read('argv').trim()).toBe('-i');
    expect(fake.read('stdin')).toBe(
      `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "lms_1/GITHUB_TOKEN" -l "Unbiase Code: GITHUB_TOKEN" -w "ghp_\\"quoted\\\\value"\n`,
    );
  });

  it('reads a secret back, and null when the Keychain has none', async () => {
    const fake = fakeSecurity();
    const secrets = new KeychainSecrets(fake.bin);
    expect(await secrets.get('lms_1', 'GITHUB_TOKEN')).toBe('va"l ue');
    expect(await secrets.get('lms_1', 'MISSING')).toBeNull();
    expect(fake.read('stdin')).toContain(`find-generic-password -s "${KEYCHAIN_SERVICE}" -a "lms_1/GITHUB_TOKEN" -w`);
  });

  it('says so when the Keychain is out of reach', async () => {
    await expect(new KeychainSecrets('/nonexistent/security').set('lms_1', 'X', 'v')).rejects.toThrow("the Keychain didn't keep X");
    expect(await new KeychainSecrets('/nonexistent/security').get('lms_1', 'X')).toBeNull();
  });
});

describe('KeychainSecrets: delete', () => {
  it('deletes the one item, through security -i', async () => {
    const fake = fakeSecurity();
    await new KeychainSecrets(fake.bin).delete('lms_1', 'GITHUB_TOKEN');
    expect(fake.read('stdin')).toBe(`delete-generic-password -s "${KEYCHAIN_SERVICE}" -a "lms_1/GITHUB_TOKEN"\n`);
  });
});

describe('MemorySecrets', () => {
  it('keeps secrets per server and name', async () => {
    const secrets = new MemorySecrets();
    await secrets.set('a', 'TOKEN', '1');
    expect(await secrets.get('a', 'TOKEN')).toBe('1');
    expect(await secrets.get('b', 'TOKEN')).toBeNull();
    await secrets.delete('a', 'TOKEN');
    expect(await secrets.get('a', 'TOKEN')).toBeNull();
  });
});
