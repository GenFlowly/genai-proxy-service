import { ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { Icon, InputTextWithHint, PillButton, SettingsCard } from '@genflowly/component-library'
import { ICONS } from '../constants/icons'
import AdminPage from './AdminPage'
import { useShell } from './ShellContext'
import { useToast } from './ToastContext'
import styles from './DesktopOnly.module.css'

interface DesktopOnlyProps {
    /** The phone header's title while the notice shows. */
    title: string
    /** What the editor edits, plural and capitalized, e.g. "Agents". */
    subject: string
    /** Cards under the notice on a phone, e.g. the item's details. */
    aside?: ReactNode
    children: ReactNode
}

/**
 * Editors need a desktop-sized screen. On a phone this shows "Desktop screen needed" with the
 * page's link to copy instead of mounting the editor, so the editor and its data never load there.
 */
export default function DesktopOnly({ title, subject, aside, children }: DesktopOnlyProps) {
    const { isPhone } = useShell()
    const { pathname, search } = useLocation()
    const { showToast, showError } = useToast()
    if (!isPhone) return <>{children}</>

    const link = `${window.location.origin}${pathname}${search}`
    const shownLink = link.replace(/^https?:\/\//, '')
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(link)
            showToast('Link copied')
        } catch {
            showError(null, 'Could not copy the link.')
        }
    }

    return (
        <AdminPage title={title} legacy={false}>
            <SettingsCard aria-label="Desktop screen needed" data-testid="desktop-only-notice">
                <div className={styles.notice}>
                    <Icon src={ICONS.STEPS} size={24} className={styles.icon} />
                    <span className={styles.title}>Desktop screen needed</span>
                    <span className={styles.text}>
                        {subject} are edited on a desktop-sized screen. Open this link on a computer, or copy it for later.
                    </span>
                    <InputTextWithHint value={shownLink} readOnly className={styles.field} data-testid="desktop-only-link" />
                    <PillButton
                        label="Copy link"
                        icon={ICONS.LINK}
                        iconSize={14}
                        variant="secondary"
                        className={styles.copy}
                        onClick={() => void copy()}
                        data-testid="desktop-only-copy"
                    />
                </div>
            </SettingsCard>
            {aside}
        </AdminPage>
    )
}
