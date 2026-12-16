import { createContext, useContext } from 'react'
import { NavLocation } from './navConfig'

/** What the page on screen tells the phone header. */
export interface ShellPageHeader {
    title: string
    subtitle?: string
    /** The page has knowledge cards, so the header shows the info button that opens them. */
    hasKnowledge: boolean
}

export interface ShellContextValue {
    isPhone: boolean
    /** The nav row of the page on screen; null for a URL outside the nav. */
    location: NavLocation | null
    setHeader: (header: ShellPageHeader | null) => void
    /** The phone's "About this page" drawer. */
    infoOpen: boolean
    closeInfo: () => void
    /** The right dock's element, which a page portals its dock into; null on phones. */
    dockTarget: HTMLElement | null
    setDockOpen: (open: boolean) => void
}

export const ShellContext = createContext<ShellContextValue | null>(null)

export function useShell(): ShellContextValue {
    const context = useContext(ShellContext)
    if (!context) throw new Error('useShell must be used within the AdminShell')
    return context
}
