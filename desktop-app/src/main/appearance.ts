import type { NativeTheme } from 'electron';

/** What View › Appearance offers: the page and the window chrome follow it through nativeTheme (UA-521). */
export type Appearance = 'light' | 'dark' | 'system';

export const APPEARANCES: readonly { id: string; label: string; value: Appearance }[] = [
  { id: 'appearance-light', label: 'Light', value: 'light' },
  { id: 'appearance-dark', label: 'Dark', value: 'dark' },
  { id: 'appearance-system', label: 'System', value: 'system' },
];

export function isAppearance(value: unknown): value is Appearance {
  return APPEARANCES.some((choice) => choice.value === value);
}

/** The file the choice is kept in, as a JsonFile reads and writes it. */
export interface AppearanceFile {
  read(): { appearance?: unknown };
  write(value: { appearance: Appearance }): void;
}

/**
 * The person's choice of appearance, kept across launches. Applied as nativeTheme.themeSource, so the
 * window's chrome, the menus and the page's prefers-color-scheme all change together: the page keeps
 * its "system" mode inside the Mac app and follows the media query.
 */
export class AppearanceSetting {
  constructor(private readonly file: AppearanceFile, private readonly theme: Pick<NativeTheme, 'themeSource'>) {}

  /** The kept choice; System when nothing valid is kept. */
  get current(): Appearance {
    const { appearance } = this.file.read();
    return isAppearance(appearance) ? appearance : 'system';
  }

  /** Puts the kept choice into effect, at launch. */
  apply(): void {
    this.theme.themeSource = this.current;
  }

  /** Keeps a new choice and puts it into effect. */
  set(value: Appearance): void {
    this.file.write({ appearance: value });
    this.theme.themeSource = value;
  }
}
