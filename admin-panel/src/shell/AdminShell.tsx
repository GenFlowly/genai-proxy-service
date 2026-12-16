import { ReactNode, useEffect, useMemo, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { MobileHeader, ScrollArea } from '@genflowly/component-library'
import { ICONS } from '../constants/icons'
import { backendHost } from '../config/env'
import { findNavLocation } from './navConfig'
import { ShellContext, ShellContextValue, ShellPageHeader } from './ShellContext'
import { useIsPhone } from './useIsPhone'
import Navbar from './Navbar'
import AdminSidebar from './AdminSidebar'
import PhoneMenu from './PhoneMenu'
import styles from './AdminShell.module.css'

/**
 * Every signed-in page sits in this shell, the web app's chat-page layout: on desktop the navbar,
 * then the sidebar, the bordered main panel and an optional right dock on the page background
 * with 8px between them, and the footer; on a phone the floating header over the page and the
 * full-screen menu behind its hamburger. Pages fill the main panel through AdminPage.
 */
export default function AdminShell({ children }: { children: ReactNode }) {
    const isPhone = useIsPhone()
    const { pathname } = useLocation()
    const location = useMemo(() => findNavLocation(pathname), [pathname])
    const [header, setHeader] = useState<ShellPageHeader | null>(null)
    const [infoOpen, setInfoOpen] = useState(false)
    const [menuOpen, setMenuOpen] = useState(false)
    const [dockTarget, setDockTarget] = useState<HTMLElement | null>(null)
    const [dockOpen, setDockOpen] = useState(false)

    useEffect(() => {
        setMenuOpen(false)
        setInfoOpen(false)
    }, [pathname])

    const value = useMemo<ShellContextValue>(() => ({
        isPhone,
        location,
        setHeader,
        infoOpen,
        closeInfo: () => setInfoOpen(false),
        dockTarget: isPhone ? null : dockTarget,
        setDockOpen,
    }), [isPhone, location, infoOpen, dockTarget])

    if (isPhone) {
        return (
            <ShellContext.Provider value={value}>
                <div className={styles.phone} data-testid="admin-shell-phone">
                    <MobileHeader
                        title={header?.title ?? location?.row.label ?? 'Admin'}
                        subtitle={header?.subtitle}
                        onMenuClick={() => setMenuOpen(true)}
                        trailingAction={header?.hasKnowledge ? {
                            icon: ICONS.INFO,
                            label: 'About this page',
                            onClick: () => setInfoOpen(true),
                            'data-testid': 'page-info-button',
                        } : undefined}
                    />
                    <ScrollArea className={styles.phoneBody} data-testid="admin-main">
                        {children}
                    </ScrollArea>
                    {menuOpen && <PhoneMenu onClose={() => setMenuOpen(false)} />}
                </div>
            </ShellContext.Provider>
        )
    }

    return (
        <ShellContext.Provider value={value}>
            <div className={styles.app} data-testid="admin-shell">
                <Navbar />
                <div className={styles.layout}>
                    <AdminSidebar />
                    <main className={styles.main} data-testid="admin-main">
                        {children}
                    </main>
                    <aside
                        ref={setDockTarget}
                        className={styles.dock}
                        hidden={!dockOpen}
                        aria-label="Details"
                        data-testid="admin-dock"
                    />
                </div>
                <footer className={styles.footer} data-testid="admin-footer">
                    <span>{backendHost()}</span>
                    <span>© {new Date().getFullYear()} Genflowly</span>
                </footer>
            </div>
        </ShellContext.Provider>
    )
}
