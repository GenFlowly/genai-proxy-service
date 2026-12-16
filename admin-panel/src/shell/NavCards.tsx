import { useState } from 'react'
import { Icon, SidebarWidget } from '@genflowly/component-library'
import { NavCard, NavCountSource } from './navConfig'
import styles from './NavCards.module.css'

interface NavCardsProps {
    cards: NavCard[]
    /** The row of the page on screen. */
    activeRowKey: string | null
    counts: Partial<Record<NavCountSource, number>>
    onNavigate: (path: string) => void
    /** The full-screen phone menu: finger-sized rows. */
    touch?: boolean
    /** The sidebar search: while it has text every card stays open, so a match is never hidden in a closed one. */
    query?: string
}

/**
 * The admin navigation: one card per area with the library's card header (chevron, icon,
 * title) over its rows, each row an icon, a label and a count. The same cards fill the desktop
 * sidebar and, touch-sized, the phone menu.
 */
export default function NavCards({ cards, activeRowKey, counts, onNavigate, touch = false, query = '' }: NavCardsProps) {
    const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
    const searching = query.trim() !== ''

    if (searching && cards.length === 0) {
        return (
            <SidebarWidget className={styles.emptyCard} data-testid="nav-no-match">
                <p className={styles.empty}>No pages match “{query.trim()}”.</p>
            </SidebarWidget>
        )
    }

    return (
        <>
            {cards.map((card) => (
                <SidebarWidget
                    key={card.key}
                    variant="history"
                    title={card.title}
                    icon={card.icon}
                    collapsible
                    collapsed={searching ? false : collapsed[card.key] ?? false}
                    onCollapsedChange={(next) => setCollapsed((current) => ({ ...current, [card.key]: next }))}
                    collapseLabel={`Collapse ${card.title}`}
                    expandLabel={`Expand ${card.title}`}
                    touch={touch}
                    toggleTestId={`nav-card-${card.key}-toggle`}
                    data-testid={`nav-card-${card.key}`}
                    list={{
                        groups: [{
                            id: card.key,
                            label: '',
                            items: card.rows.map((row) => {
                                const count = row.count ? counts[row.count] : undefined
                                return {
                                    id: row.key,
                                    label: (
                                        <span className={styles.row}>
                                            <Icon src={row.icon} size={touch ? 18 : 16} className={touch ? styles.touchIcon : styles.icon} />
                                            <span className={styles.label}>{row.label}</span>
                                            {count != null && count > 0 && (
                                                <span className={styles.count} data-testid={`nav-count-${row.key}`}>{count}</span>
                                            )}
                                        </span>
                                    ),
                                    isActive: row.key === activeRowKey,
                                    ariaCurrent: 'page' as const,
                                    onSelect: () => row.path && onNavigate(row.path),
                                    testId: `nav-row-${row.key}`,
                                }
                            }),
                        }],
                        isLoading: false,
                        hasError: false,
                        errorText: '',
                        emptyText: '',
                        listAriaLabel: card.title,
                    }}
                />
            ))}
        </>
    )
}
