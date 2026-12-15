/**
 * The login shell tests use: zsh with none of the developer's startup files. The app asks the
 * login shell for PATH, and on a busy Mac a ~/.zshrc can take its whole 5 s limit, or change the
 * PATH the tests see.
 */
export const CLEAN_SHELL_ENV: Record<string, string> = { SHELL: '/bin/zsh', ZDOTDIR: '/var/empty' };
