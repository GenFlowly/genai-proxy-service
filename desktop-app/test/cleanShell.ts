/**
 * The login shell tests use: zsh with none of the developer's startup files. The app asks the
 * login shell for PATH, and on a busy Mac a ~/.zshrc can take 30 s and more; an interactive zsh
 * ignores the SIGTERM that should end it after 5 s.
 */
export const CLEAN_SHELL_ENV: Record<string, string> = { SHELL: '/bin/zsh', ZDOTDIR: '/var/empty' };
