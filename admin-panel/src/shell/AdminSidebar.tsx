import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { CollapseStrip, MenuSearchField, ResizableSidebar, SidebarRail } from '@genflowly/component-library'
import { ICONS } from '../constants/icons'
import { searchNavCards, visibleNavCards } from './navConfig'
import NavCards from './NavCards'
import { useNavCounts } from './useNavCounts'
import { useShell } from './ShellContext'

const COLLAPSED_STORAGE_KEY = 'adminSidebarCollapsed'

function storedCollapsed(): boolean {
    try {
        return localStorage.getItem(COLLAPSED_STORAGE_KEY) === 'true'
    } catch {
        return false
    }
}

/**
 * The desktop sidebar, as the web app's Agents sidebar: the search field, the nav cards and the
 * collapse strip, drag-resizable, collapsing to a rail.
 */
export default function AdminSidebar() {
    const navigate = useNavigate()
    const { location } = useShell()
    const counts = useNavCounts()
    const [query, setQuery] = useState('')
    const [collapsed, setCollapsedState] = useState(storedCollapsed)
    const cards = useMemo(() => searchNavCards(visibleNavCards(), query), [query])

    const setCollapsed = (next: boolean) => {
        setCollapsedState(next)
        try {
            localStorage.setItem(COLLAPSED_STORAGE_KEY, String(next))
        } catch {
            // Storage can be refused; the sidebar then reopens expanded next time.
        }
    }

    if (collapsed) {
        return (
            <SidebarRail
                side="left"
                aria-label="Admin navigation"
                items={[{ id: 'search', icon: ICONS.SEARCH, label: 'Search admin', onClick: () => setCollapsed(false), testId: 'admin-rail-search' }]}
                expandLabel="Expand sidebar"
                onExpand={() => setCollapsed(false)}
                expandTestId="admin-sidebar-expand"
                data-testid="admin-sidebar-rail"
            />
        )
    }

    return (
        <ResizableSidebar
            storageKey="adminSidebarWidth"
            defaultWidth={240}
            minWidth={200}
            maxWidth={320}
            aria-label="Admin navigation"
            data-testid="admin-sidebar"
            handleTestId="admin-sidebar-resize-handle"
            header={
                <MenuSearchField
                    value={query}
                    onChange={setQuery}
                    placeholder="Search admin"
                    clearLabel="Clear search"
                    variant="sidebar"
                    data-testid="admin-sidebar-search"
                />
            }
            footer={
                <CollapseStrip
                    direction="left"
                    label="Collapse sidebar"
                    onClick={() => setCollapsed(true)}
                    aria-expanded={true}
                    data-testid="admin-sidebar-collapse"
                />
            }
        >
            <NavCards
                cards={cards}
                activeRowKey={location?.row.key ?? null}
                counts={counts}
                query={query}
                onNavigate={(path) => {
                    setQuery('')
                    navigate(path)
                }}
            />
        </ResizableSidebar>
    )
}
