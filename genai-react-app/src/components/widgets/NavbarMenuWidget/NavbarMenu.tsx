import React from 'react';
import { Link, useLocation } from 'react-router';
import styles from './NavbarMenu.module.scss';
import { useLayout } from '../../../context/LayoutContext';
import { isDesktopApp } from '../../../utils/desktopApp';

export interface NavItem {
    id: string;
    label: string;
    path: string;
    /** Shown only inside the Mac app. */
    desktopOnly?: boolean;
}

export const NAV_ITEMS: NavItem[] = [
    { id: 'chat', label: 'Chat', path: '/chat' },
    { id: 'build', label: 'Build', path: '/build', desktopOnly: true },
    { id: 'memory', label: 'Memory', path: '/memory' },
    { id: 'agents', label: 'Agents', path: '/agents' },
    { id: 'instructions', label: 'Instructions', path: '/instructions' },
];

/** The items this app shows: Build only inside the Mac app. */
export const visibleNavItems = (userAgent: string = navigator.userAgent): NavItem[] =>
    NAV_ITEMS.filter(item => !item.desktopOnly || isDesktopApp(userAgent));

export const isNavItemActive = (pathname: string, itemPath: string): boolean =>
    pathname === itemPath || (itemPath !== '/' && pathname.startsWith(itemPath));

export const NavbarMenu: React.FC = () => {
    const location = useLocation();
    const { setLeftSidebarExpanded } = useLayout();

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
                        to={item.path}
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
