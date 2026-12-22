import React from 'react';
import { Link, useLocation } from 'react-router';
import styles from './NavbarMenu.module.scss';
import { useLayout } from '../../../context/LayoutContext';
import { useLastConversationPaths } from '../../../hooks/lastConversationPath';
import { Space } from '../../../models/conversationHistory.models';
import { isDesktopApp } from '../../../utils/desktopApp';

export interface NavItem {
    id: string;
    label: string;
    path: string;
    /** Shown only inside the Mac app. */
    desktopOnly?: boolean;
    /** The space whose page this is: its link goes back to the conversation last open there. */
    space?: Space;
}

export const NAV_ITEMS: NavItem[] = [
    { id: 'chat', label: 'Chat', path: '/chat', space: 'chat' },
    { id: 'build', label: 'Build', path: '/build', desktopOnly: true, space: 'build' },
    { id: 'memory', label: 'Memory', path: '/memory' },
    { id: 'agents', label: 'Agents', path: '/agents' },
    { id: 'instructions', label: 'Instructions', path: '/instructions' },
];

/** The items this app shows: Build only inside the Mac app. */
export const visibleNavItems = (userAgent: string = navigator.userAgent): NavItem[] =>
    NAV_ITEMS.filter(item => !item.desktopOnly || isDesktopApp(userAgent));

export const isNavItemActive = (pathname: string, itemPath: string): boolean =>
    pathname === itemPath || (itemPath !== '/' && pathname.startsWith(itemPath));

/**
 * Where an item's link goes: Chat and Build to the conversation last open there in this tab, as a
 * bare /chat or /build starts a new chat; every other item to its page.
 */
export function useNavItemPath(): (item: NavItem) => string {
    const remembered = useLastConversationPaths();
    return item => (item.space && remembered[item.space]) || item.path;
}

export const NavbarMenu: React.FC = () => {
    const location = useLocation();
    const { setLeftSidebarExpanded } = useLayout();
    const pathOf = useNavItemPath();

    const handleLinkClick = () => {
        setLeftSidebarExpanded(false);
    };

    return (
        <div className={styles.navLinks} data-testid="navbar-menu">
            {visibleNavItems().map((item) => {
                const isActive = isNavItemActive(location.pathname, item.path);
                return (
                    <Link
                        key={item.id}
                        to={pathOf(item)}
                        className={`${styles.navLink} ${isActive ? styles.activeNavLink : ''}`}
                        data-testid={`navbar-item-${item.id}`}
                        onClick={handleLinkClick}
                    >
                        {item.label}
                    </Link>
                );
            })}
        </div>
    );
};
