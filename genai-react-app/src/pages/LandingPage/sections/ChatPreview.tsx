import React from 'react'
import { useTranslation } from 'react-i18next'
import logo from '../../../assets/icons/logo.png'
import page from '../LandingPage.module.scss'
import styles from './ChatPreview.module.scss'

const COLUMNS = ['openai', 'anthropic', 'xai'] as const

/** A drawing of the chat page: one prompt, three models answering, the cost of each. Demo text, no requests. */
export function ChatPreview(): React.ReactElement {
    const { t } = useTranslation()
    const has = (key: string) => t(key) !== key

    return (
        <>
            <p className={page.srOnly}>{t('landing.hero.previewDescription')}</p>
            <div className={styles.preview} aria-hidden="true" data-testid="landing-chat-preview">
                <div className={styles.strip}>
                    <img src={logo} alt="" />
                    <span>{t('landing.preview.tabs')}</span>
                </div>
                <div className={styles.body}>
                    <div className={styles.request}>
                        <div className={styles.who}>{t('landing.preview.promptLabel')}</div>
                        {t('landing.preview.prompt')}
                    </div>
                    <div className={styles.columns}>
                        {COLUMNS.map(id => {
                            const k = `landing.preview.columns.${id}`
                            return (
                                <article key={id} className={styles.column} data-testid={`landing-preview-${id}`}>
                                    <div className={styles.columnHead}>
                                        <strong>{t(`${k}.model`)}</strong>
                                        <span className={styles.cost}>{t(`${k}.cost`)}</span>
                                    </div>
                                    <p>{t(`${k}.p1`)}</p>
                                    <ul>
                                        <li>{t(`${k}.li1`)}</li>
                                        <li>
                                            {t(`${k}.li2`)}
                                            {id === 'xai' && <> <span className={styles.cite}>1</span>.</>}
                                        </li>
                                        {has(`${k}.li3`) && <li>{t(`${k}.li3`)}</li>}
                                    </ul>
                                    <p>{t(`${k}.p2`)}</p>
                                </article>
                            )
                        })}
                    </div>
                    <div className={styles.composer}>
                        <span>{t('landing.preview.composer')}</span>
                        <span className={styles.send} />
                    </div>
                </div>
            </div>
        </>
    )
}
