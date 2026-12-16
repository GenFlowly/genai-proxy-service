import { Link } from 'react-router-dom'
import { config } from '../config/env'
import logo from '../assets/icons/logo.png'
import { HOME_PATH } from './navConfig'
import ThemeToggle from './ThemeToggle'
import AccountMenu from './AccountMenu'
import styles from './Navbar.module.css'

/**
 * The 24px menu-bar strip, as the web app's navbar: logo, the Admin tab, the stage, theme and
 * account. Signed out ([account] false) it has no account menu.
 */
export default function Navbar({ account = true }: { account?: boolean }) {
    return (
        <nav className={styles.navbar} aria-label="Admin" data-testid="navbar">
            <div className={styles.left}>
                <Link to={HOME_PATH} className={styles.logoLink} aria-label="Admin home">
                    <img src={logo} alt="Genflowly" className={styles.logo} />
                </Link>
                <div className={styles.tabs}>
                    <Link to={HOME_PATH} className={`${styles.tab} ${styles.activeTab}`} aria-current="page" data-testid="navbar-tab-admin">
                        Admin
                    </Link>
                </div>
                {config.envLabel && (
                    <span className={styles.env} data-testid="env-pill">{config.envLabel}</span>
                )}
            </div>
            <div className={styles.right}>
                <ThemeToggle />
                {account && <AccountMenu />}
            </div>
        </nav>
    )
}
