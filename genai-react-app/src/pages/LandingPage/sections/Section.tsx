import React from 'react'
import styles from '../LandingPage.module.scss'

interface SectionProps {
    id: string
    eyebrow: string
    title: string
    sub?: string
    /** The copy goes on the right, the panel on the left. */
    reverse?: boolean
    children: React.ReactNode
}

/** A feature section: eyebrow, title and sub-line on one side, a panel on the other. */
export function Section({ id, eyebrow, title, sub, reverse, children }: SectionProps): React.ReactElement {
    const headingId = `${id}-title`
    return (
        <section id={id} className={styles.section} aria-labelledby={headingId}>
            <div className={`${styles.wrap} ${styles.split} ${reverse ? styles.splitReverse : ''}`}>
                <div className={styles.splitCopy}>
                    <p className={styles.eyebrow}>{eyebrow}</p>
                    <h2 id={headingId} className={styles.title}>{title}</h2>
                    {sub && <p className={styles.sub}>{sub}</p>}
                </div>
                {children}
            </div>
        </section>
    )
}
