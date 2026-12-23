import React from 'react'
import { useNavigate, useLocation, Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../../context/AuthContext'
import styles from './Navbar.module.scss'
import { useLayout } from '../../context/LayoutContext'
import { ICONS } from '../../constants/icons'
import { Icon, Tooltip } from '@genflowly/component-library'

import logo from '../../assets/icons/logo.png'
import { UserAvatarButton } from '@genflowly/component-library'
import { NavbarMenu } from '../widgets/NavbarMenuWidget/NavbarMenu'
import ThemeToggle from '../common/ThemeToggle/ThemeToggle'
import { useOpenAppMenu } from '../../hooks/useAppMenu'
import { isDesktopApp } from '../../utils/desktopApp'

interface NavbarProps {
    /** What the centre holds; the app's page links unless a page brings its own. */
    menu?: React.ReactNode
}

/**
 * The strip along the top of every page: the page links, the theme and the account. Inside the Mac
 * app there is none: its native menu bar carries the pages (a menu each, UA-562), Settings… and who is
 * signed in, and View › Appearance the theme, so the page starts right under the window's title bar (UA-521).
 */
export default function Navbar({ menu = <NavbarMenu /> }: NavbarProps = {}): React.ReactElement | null {
    const { t } = useTranslation()
    const { loginWithRedirect, isAuthenticated, isOnboarding, user, customerPicture, customerName } = useAuth()
    const { toggleRightSidebar } = useLayout()
    const openAppMenu = useOpenAppMenu()
    const navigate = useNavigate()
    const location = useLocation()
    // The right sidebar (AI settings) only exists on the Chat and Build pages
    const isChatPage = location.pathname.startsWith('/chat') || location.pathname.startsWith('/build')

    const displayPicture = customerPicture || user?.picture
    const displayName = customerName || user?.name || t("layout.navbar.account")

    const handleSettingsClick = () => {
        React.startTransition(() => {
            navigate('/settings')
        })
    }

    if (isDesktopApp(navigator.userAgent)) return null

    return (
        <nav className={styles.navbar}>
            <div className={styles.container}>
                <div className={styles.leftControls}>
                    <button onClick={openAppMenu} className={styles.mobileToggle} aria-label={t("layout.mobileMenu.menu")} data-testid="mobile-left-sidebar-toggle">
                        <Icon src={ICONS.MENU} size={18} />
                    </button>
                    <Tooltip content={t("layout.navbar.home")} position="bottom">
                        <Link to="/" className={styles.logoLink} aria-label={t("layout.navbar.home")} data-testid="navbar-logo-link">
                            <img src={logo} alt={t("layout.navbar.logoAlt")} className={styles.logoImage} />
                        </Link>
                    </Tooltip>
                </div>

                <div className={styles.centerControls}>
                    {menu}
                </div>

                <div className={styles.rightControls}>
                    <ThemeToggle />
                    <div className={styles.auth}>
                        {!isAuthenticated && isOnboarding ? (
                            // First-time login: onboarding hasn't produced a
                            // customerId yet — don't flash the Login button
                            <div
                                className={styles.authPlaceholder}
                                aria-label={t("layout.navbar.signingIn")}
                                data-testid="auth-onboarding-placeholder"
                            />
                        ) : !isAuthenticated || !user ? (
                            <button
                                onClick={() => loginWithRedirect()}
                                className={styles.loginButton}
                                data-testid="login-button"
                            >
                                <Icon src={ICONS.LOGIN} size={14} aria-hidden={true} />
                                <span>{t("layout.navbar.login")}</span>
                            </button>
                        ) : (
                            <div className={styles.accountMenu}>
                                <Tooltip content={t("layout.navbar.settings")} position="bottom">
                                    <UserAvatarButton
                                        onClick={handleSettingsClick}
                                        displayName={displayName}
                                        displayPicture={displayPicture}
                                        title={undefined}
                                        data-testid="user-avatar-button"
                                    />
                                </Tooltip>
                            </div>
                        )}
                    </div>
                    {isChatPage && (
                        <button onClick={toggleRightSidebar} className={styles.mobileToggle} aria-label={t("layout.mobileFullPageModal.aiSettings")} data-testid="mobile-right-sidebar-toggle">
                            <Icon src={ICONS.MODELS} size={18} />
                        </button>
                    )}
                </div>
            </div>
        </nav>
    )
}
