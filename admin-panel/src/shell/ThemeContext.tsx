import { createContext, ReactNode, useContext, useEffect, useMemo, useState } from 'react'

export type ThemeMode = 'light' | 'dark' | 'system'
export type EffectiveTheme = 'light' | 'dark'

/** Same key and values as the web app's ThemeContext. */
const STORAGE_KEY = 'theme'

interface ThemeContextValue {
    theme: EffectiveTheme
    themeMode: ThemeMode
    setThemeMode: (mode: ThemeMode) => void
}

const ThemeContext = createContext<ThemeContextValue | null>(null)

function storedThemeMode(): ThemeMode {
    try {
        const stored = localStorage.getItem(STORAGE_KEY)
        return stored === 'light' || stored === 'dark' || stored === 'system' ? stored : 'system'
    } catch {
        return 'system'
    }
}

function systemPrefersDark(): boolean {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches
}

function resolve(mode: ThemeMode): EffectiveTheme {
    return mode === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : mode
}

/**
 * The component library themes on [data-theme] on <html>; data-color-mode drives its
 * markdown editor and preview, which otherwise follow the OS instead of the chosen theme.
 */
function applyTheme(theme: EffectiveTheme): void {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.setAttribute('data-color-mode', theme)
}

/** Paints the stored theme before the first render, so a reload never flashes the other one. */
export function applyStoredTheme(): void {
    applyTheme(resolve(storedThemeMode()))
}

/** Light, dark or the system's, chosen in the navbar and remembered in this browser like the web app. */
export function ThemeProvider({ children }: { children: ReactNode }) {
    const [themeMode, setThemeModeState] = useState<ThemeMode>(storedThemeMode)
    const [theme, setTheme] = useState<EffectiveTheme>(() => resolve(themeMode))

    useEffect(() => {
        const effective = resolve(themeMode)
        setTheme(effective)
        applyTheme(effective)
        if (themeMode !== 'system' || typeof window.matchMedia !== 'function') return
        const query = window.matchMedia('(prefers-color-scheme: dark)')
        const follow = (event: MediaQueryListEvent) => {
            const next = event.matches ? 'dark' : 'light'
            setTheme(next)
            applyTheme(next)
        }
        query.addEventListener?.('change', follow)
        return () => query.removeEventListener?.('change', follow)
    }, [themeMode])

    const value = useMemo<ThemeContextValue>(() => ({
        theme,
        themeMode,
        setThemeMode: (mode) => {
            setThemeModeState(mode)
            try {
                localStorage.setItem(STORAGE_KEY, mode)
            } catch {
                // Private windows can refuse storage; the choice then lasts for this tab.
            }
        },
    }), [theme, themeMode])

    return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): ThemeContextValue {
    const context = useContext(ThemeContext)
    if (!context) throw new Error('useTheme must be used within a ThemeProvider')
    return context
}
