import { PillButton } from '@genflowly/component-library'
import { backendHost } from '../config/env'
import { ICONS } from '../constants/icons'
import logo from '../assets/icons/logo.png'
import Navbar from '../shell/Navbar'
import { useIsPhone } from '../shell/useIsPhone'
import styles from './SignInPage.module.css'

interface SignInPageProps {
    /** Starts the Auth0 sign-in. */
    onSignIn: () => void
    /** The last sign-in's failure, e.g. "access_denied": the page then offers another account. */
    error?: string
}

/**
 * Where a signed-out admin lands: the brand, what the panel is, the Auth0 button and the backend
 * this build talks to. In the theme the browser last chose, light or dark.
 */
export default function SignInPage({ onSignIn, error }: SignInPageProps) {
    const isPhone = useIsPhone()
    return (
        <div className={styles.page} data-testid="sign-in-page">
            {!isPhone && <Navbar account={false} />}
            <main className={styles.center}>
                <div className={styles.card}>
                    <div className={styles.brand}>
                        <img src={logo} alt="Genflowly" className={styles.logo} />
                        <span className={styles.brandName}>Admin panel</span>
                    </div>
                    <p className={styles.lead}>
                        Internal tool for the Genflowly platform. Sign in with your verified genflowly.com account.
                    </p>
                    {error && <p className={styles.error} role="alert">Sign-in failed: {error}</p>}
                    <PillButton
                        label={error ? 'Sign in with a different account' : 'Sign in'}
                        icon={ICONS.LOGIN}
                        iconSize={14}
                        size="lg"
                        className={isPhone ? styles.block : undefined}
                        onClick={onSignIn}
                        data-testid="sign-in"
                    />
                    <span className={styles.backend}>Backend {backendHost()}</span>
                </div>
            </main>
            {!isPhone && (
                <footer className={styles.footer}>
                    <span>{backendHost()}</span>
                    <span>© {new Date().getFullYear()} Genflowly</span>
                </footer>
            )}
        </div>
    )
}
