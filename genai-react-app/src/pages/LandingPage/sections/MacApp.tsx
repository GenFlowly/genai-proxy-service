import React from 'react'
import { useTranslation } from 'react-i18next'
import { AgentSteps } from './AgentSteps'
import { DownloadLink } from './DownloadLink'
import page from '../LandingPage.module.scss'
import styles from './Panels.module.scss'

const EVENTS = ['read', 'edit1', 'bash1', 'edit2', 'bash2']

export function MacApp(): React.ReactElement {
    const { t } = useTranslation()
    return (
        <section id="mac" className={page.section} aria-labelledby="mac-title">
            <div className={`${page.wrap} ${page.mac}`}>
                <div className={page.macCopy}>
                    <div>
                        <p className={page.eyebrow}>{t('landing.mac.eyebrow')}</p>
                        <h2 id="mac-title" className={page.title}>{t('landing.mac.title')}</h2>
                        <p className={page.lead}>{t('landing.mac.line')}</p>
                    </div>
                    <div className={page.macActions}>
                        <DownloadLink label={t('landing.mac.download')} data-testid="landing-download-mac" />
                        <p className={page.fine}>{t('landing.mac.fine')}</p>
                    </div>
                </div>
                <div>
                    <p className={page.srOnly}>{t('landing.mac.description')}</p>
                    <div className={styles.macWindow} aria-hidden="true" data-testid="landing-mac-window">
                        <div className={styles.titleBar}>
                            <span className={styles.dots}><i /><i /><i /></span>
                            <span className={styles.windowName}>{t('landing.mac.windowTitle')}</span>
                            <span>{t('landing.mac.windowMeta')}</span>
                        </div>
                        <div className={styles.windowBody}>
                            <AgentSteps stateOf={id => t(`landing.mac.states.${id}`)} codingName={t('landing.mac.codingName')} />
                            <div className={styles.lane}>
                                <p className={styles.laneTitle}>{t('landing.mac.laneTitle')}</p>
                                {EVENTS.map(event => (
                                    <div key={event} className={styles.event}>
                                        <b>{t(`landing.mac.events.${event}.tool`)}</b>
                                        <span>{t(`landing.mac.events.${event}.text`)}</span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </section>
    )
}
