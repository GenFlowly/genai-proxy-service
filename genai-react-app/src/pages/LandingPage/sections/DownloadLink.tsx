import React from 'react'
import { Icon } from '@genflowly/component-library'
import { ICONS } from '../../../constants/icons'
import { endpoints } from '../../../config/endpoints'
import styles from '../LandingPage.module.scss'

interface DownloadLinkProps {
    label: string
    variant?: 'primary' | 'secondary'
    'data-testid'?: string
}

/** A pill-shaped link to the latest Mac app DMG, served by the API's download route. */
export function DownloadLink({ label, variant = 'primary', 'data-testid': testId }: DownloadLinkProps): React.ReactElement {
    return (
        <a
            href={endpoints.desktopDownload}
            className={`${styles.pillLink} ${variant === 'secondary' ? styles.pillLinkSecondary : ''}`}
            rel="noopener"
            data-testid={testId}
        >
            <Icon src={ICONS.DOWNLOAD} size={18} aria-hidden={true} />
            <span>{label}</span>
        </a>
    )
}
