import path from 'path';

/**
 * What a command may reach at "Edit files and run commands", whichever CLI runs it (UA-163). Each
 * adapter turns these into its own CLI's sandbox settings.
 */

/** Where a command may connect: package registries and GitHub. */
export const COMMAND_DOMAINS = [
  'registry.npmjs.org', 'registry.yarnpkg.com',
  'pypi.org', 'files.pythonhosted.org',
  'crates.io', 'index.crates.io', 'static.crates.io',
  'proxy.golang.org', 'sum.golang.org',
  'rubygems.org',
  'github.com', '*.github.com', '*.githubusercontent.com',
];

/** Saved credentials in the home folder that a command may not read. */
export const CREDENTIAL_PATHS = ['.ssh', '.aws', '.config/gh', '.gnupg', '.netrc', '.docker', '.kube'];

/**
 * Folders in the home folder that hold the person's own files and data, which a command may not
 * read either: documents, downloads and media, iCloud Drive, and the Mail, Messages, Safari,
 * Contacts, Calendar and Photos data in Library. git, node, npm, python and pip read none of them
 * (probed with the sandbox's denial log, UA-126). A workspace folder inside one stays usable: each
 * adapter lets the folder itself through.
 */
export const PERSONAL_PATHS = [
  'Documents', 'Desktop', 'Downloads', 'Pictures', 'Movies', 'Music',
  'Library/Mobile Documents',
  'Library/Mail', 'Library/Messages', 'Library/Safari',
  'Library/Application Support/AddressBook', 'Library/Calendars', 'Library/Photos',
];

/**
 * The cache folder sandboxed commands share: package managers download into it instead of the
 * person's own caches, so nothing a command writes reaches their work outside our app.
 */
export function commandCacheFolder(home: string): string {
  return path.join(home, 'Library', 'Caches', 'Unbiase Code', 'commands');
}

/** The package managers' cache settings, pointed into commandCacheFolder. */
export function commandCacheEnv(home: string): Record<string, string> {
  const at = (name: string) => path.join(commandCacheFolder(home), name);
  return {
    npm_config_cache: at('npm'),
    npm_config_store_dir: at('pnpm'),
    YARN_CACHE_FOLDER: at('yarn'),
    PIP_CACHE_DIR: at('pip'),
    GOCACHE: at('go-build'),
    GOMODCACHE: at('go-mod'),
  };
}
