import React from 'react'
import { useTranslation } from 'react-i18next'
import menuStyles from '../../../components/widgets/NavbarMenuWidget/NavbarMenu.module.scss'

export const SECTIONS = ['thinking', 'agents', 'privacy', 'memory', 'mac'] as const

/** The navbar's centre on the front page: links to its sections, drawn like the app's page links. */
export function LandingNav(): React.ReactElement {
    const { t } = useTranslation()
    return (
        <nav className={menuStyles.navLinks} aria-label={t('landing.nav.label')} data-testid="landing-nav">
            {SECTIONS.map(id => (
                <a key={id} href={`#${id}`} className={menuStyles.navLink} data-testid={`landing-nav-${id}`}>
                    {t(`landing.nav.${id}`)}
                </a>
            ))}
        </nav>
    )
}
