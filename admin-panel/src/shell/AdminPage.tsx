import { ReactNode, useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { Icon, KnowledgeStrip, ScrollArea, SettingsPageLayout } from '@genflowly/component-library'
import type { KnowledgeItem } from '@genflowly/component-library'
import { ICONS } from '../constants/icons'
import { rowCrumbs } from './navConfig'
import { useShell } from './ShellContext'
import styles from './AdminPage.module.css'

export interface Crumb {
    label: string
    /** Makes the crumb a link back up. */
    to?: string
}

export interface AdminPageProps {
    /** The page's heading, and the phone header's title. */
    title: string
    /** The phone header's second line; the nav card's title when left out. */
    subtitle?: string
    /** Crumbs after the nav row's own, e.g. the item a detail page shows. */
    crumbs?: Crumb[]
    /** Status pills beside the heading. */
    status?: ReactNode
    /** What the page does and the rules that bite: a strip on desktop, the info drawer on phones. */
    knowledge?: KnowledgeItem[]
    /**
     * 'settings': the settings pages' 880px column. 'wide': the full panel width, for tables and
     * tiles. 'full': no heading or padding, the content filling the panel's height (editors).
     */
    width?: 'settings' | 'wide' | 'full'
    /** Cards for the right dock beside the main panel (desktop only). */
    dock?: ReactNode
    /**
     * The list pages' and editors' bar under the breadcrumb (SubBar, desktop only). It takes the
     * heading's place: the page has no title or knowledge strip, and its content is padded as the
     * web app's Agents page pads its tiles.
     */
    subBar?: ReactNode
    /**
     * The page's markup still leans on the pre-shell stylesheet (index.css), which applies only
     * inside `.legacy-page`. Pages built from the library's components pass false. @default true
     */
    legacy?: boolean
    children: ReactNode
    'data-testid'?: string
}

const LAYOUT_STRINGS = {
    aboutTitle: 'About this page',
    breadcrumbLabel: 'Breadcrumbs',
    closeLabel: 'Close',
}

/**
 * The frame every page fills the main panel with: the 36px breadcrumb bar, then the heading with
 * its status, the knowledge strip and the page. On a phone the header shows the title and the
 * knowledge opens from its info button, through the library's narrow SettingsPageLayout.
 */
export default function AdminPage({
    title,
    subtitle,
    crumbs = [],
    status,
    knowledge = [],
    width = 'settings',
    dock,
    subBar,
    legacy = true,
    children,
    'data-testid': testId,
}: AdminPageProps) {
    const { isPhone, location, setHeader, infoOpen, closeInfo, dockTarget, setDockOpen } = useShell()
    const hasKnowledge = knowledge.length > 0
    const headerSubtitle = subtitle ?? location?.card.title

    useEffect(() => {
        setHeader({ title, subtitle: headerSubtitle, hasKnowledge })
        return () => setHeader(null)
    }, [setHeader, title, headerSubtitle, hasKnowledge])

    const hasDock = dock != null
    useEffect(() => {
        if (!hasDock) return
        setDockOpen(true)
        return () => setDockOpen(false)
    }, [hasDock, setDockOpen])

    const bodyClass = legacy ? 'legacy-page' : undefined
    const trail = useMemo<Crumb[]>(() => {
        if (!location) return [...crumbs]
        const base = rowCrumbs(location).map<Crumb>((label) => ({ label }))
        if (crumbs.length > 0 && location.row.path) base[base.length - 1].to = location.row.path
        return [...base, ...crumbs]
    }, [location, crumbs])

    if (isPhone) {
        return (
            <SettingsPageLayout
                title={title}
                knowledge={knowledge}
                narrow
                infoOpen={infoOpen}
                onInfoClose={closeInfo}
                strings={LAYOUT_STRINGS}
                data-testid={testId}
            >
                <div className={bodyClass}>{children}</div>
            </SettingsPageLayout>
        )
    }

    return (
        <>
            <nav className={styles.crumbs} aria-label="Breadcrumbs" data-testid="breadcrumbs">
                {trail.map((crumb, index) => {
                    const last = index === trail.length - 1
                    return (
                        <span key={`${crumb.label}-${index}`} className={styles.crumbItem}>
                            {last ? (
                                <span className={styles.current} aria-current="page">{crumb.label}</span>
                            ) : crumb.to ? (
                                <Link to={crumb.to} className={`${styles.crumb} ${styles.crumbLink}`}>{crumb.label}</Link>
                            ) : (
                                <span className={styles.crumb}>{crumb.label}</span>
                            )}
                            {!last && <Icon src={ICONS.ALT_ARROW_RIGHT} size={12} className={styles.separator} />}
                        </span>
                    )
                })}
            </nav>
            {subBar}
            {width === 'full' ? (
                <div className={`${bodyClass ?? ''} ${styles.full}`} data-testid={testId}>{children}</div>
            ) : subBar ? (
                <ScrollArea className={styles.scroll}>
                    <div className={`${bodyClass ?? ''} ${styles.listContent}`} data-testid={testId}>{children}</div>
                </ScrollArea>
            ) : (
                <ScrollArea className={styles.scroll}>
                    <div className={`${styles.page} ${width === 'wide' ? styles.wide : ''}`} data-testid={testId}>
                        <div className={styles.heading}>
                            <h1 className={styles.title}>{title}</h1>
                            {status}
                        </div>
                        <KnowledgeStrip items={knowledge} aria-label={LAYOUT_STRINGS.aboutTitle} />
                        <div className={bodyClass}>{children}</div>
                    </div>
                </ScrollArea>
            )}
            {dock != null && dockTarget && createPortal(dock, dockTarget)}
        </>
    )
}
