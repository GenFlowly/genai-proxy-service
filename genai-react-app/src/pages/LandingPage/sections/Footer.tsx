import React from 'react'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import { APP_NAME } from '../../../constants/appName'
import { config } from '../../../config/env'
import { useAuth } from '../../../context/AuthContext'
import logo from '../../../assets/icons/logo.png'
import styles from '../LandingPage.module.scss'

export function Footer(): React.ReactElement {
    const { t } = useTranslation()
    const { loginWithRedirect } = useAuth()
    const { githubUrl, iosAppUrl } = config.landing

    return (
        <footer className={styles.footer}>
            <div className={`${styles.wrap} ${styles.footerInner}`}>
                <span className={styles.brand}>
                    <img src={logo} alt="" />
                    {APP_NAME}
                </span>
                <nav className={styles.footerLinks} aria-label={t('landing.footer.label')}>
                    {githubUrl && (
                        <a href={githubUrl} rel="noopener noreferrer" target="_blank" data-testid="landing-footer-github">
                            {t('landing.footer.github')}
                        </a>
                    )}
                    <Link to="/privacy-policy" data-testid="landing-footer-privacy-policy">{t('landing.footer.privacyPolicy')}</Link>
                    <Link to="/support" data-testid="landing-footer-support">{t('landing.footer.support')}</Link>
                    {iosAppUrl && (
                        <a href={iosAppUrl} rel="noopener noreferrer" target="_blank" data-testid="landing-footer-iphone">
                            {t('landing.footer.iphone')}
                        </a>
                    )}
                    <a
                        href="/"
                        onClick={(event) => { event.preventDefault(); loginWithRedirect() }}
                        data-testid="landing-footer-sign-in"
                    >
                        {t('landing.footer.signIn')}
                    </a>
                </nav>
                <span>{t('landing.footer.copyright', { year: new Date().getFullYear() })}</span>
            </div>
        </footer>
    )
}
