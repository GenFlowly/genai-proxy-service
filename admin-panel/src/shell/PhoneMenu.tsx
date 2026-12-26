import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Icon, MenuSearchField, MobileMenu, SidebarStack, SidebarWidget } from '@genflowly/component-library'
import { ICONS } from '../constants/icons'
import { backendHost, config } from '../config/env'
import { searchNavCards, visibleNavCards } from './navConfig'
import NavCards from './NavCards'
import { useNavCounts } from './useNavCounts'
import { useShell } from './ShellContext'
import { useSignOut } from './SignOutContext'
import styles from './PhoneMenu.module.css'

/**
 * The phone's full-screen menu, as the web app's settings menu: the nav cards at touch size, a
 * card with the stage this build talks to and Sign out, and the search pill at the bottom.
 * The panel has one menu level, so the menu's own hamburger closes it like its close button.
 */
export default function PhoneMenu({ onClose }: { onClose: () => void }) {
    const navigate = useNavigate()
    const { location } = useShell()
    const counts = useNavCounts()
    const signOut = useSignOut()
    const [query, setQuery] = useState('')
    const searching = query.trim() !== ''
    const cards = useMemo(() => searchNavCards(visibleNavCards(), query), [query])
    const stage = [config.envLabel, backendHost()].filter(Boolean).join(' · ')

    return (
        <MobileMenu title="Admin menu" onOpenAppMenu={onClose} onClose={onClose} data-testid="phone-menu">
            <div className={styles.cards}>
                <SidebarStack touch>
                    <NavCards
                        cards={cards}
                        activeRowKey={location?.row.key ?? null}
                        counts={counts}
                        touch
                        query={query}
                        onNavigate={(path) => {
                            navigate(path)
                            onClose()
                        }}
                    />
                    {!searching && (
                        <SidebarWidget className={styles.linkCard} data-testid="phone-menu-account">
                            <div className={styles.stage} data-testid="phone-menu-stage">{stage}</div>
                            <div className={styles.divider} />
                            <button type="button" className={styles.signOut} onClick={signOut} data-testid="phone-menu-sign-out">
                                <Icon src={ICONS.LOGOUT} size={18} />
                                <span>Sign out</span>
                            </button>
                        </SidebarWidget>
                    )}
                </SidebarStack>
            </div>
            <MenuSearchField
                value={query}
                onChange={setQuery}
                placeholder="Search admin"
                clearLabel="Clear search"
                data-testid="phone-menu-search"
            />
        </MobileMenu>
    )
}
