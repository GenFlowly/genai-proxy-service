import { Icon, PillButton } from '@genflowly/component-library'
import { ICONS } from '../../constants/icons'
import { plural } from '../../lib/format'
import styles from './allowlist.module.css'

interface SaveBarProps {
    /** How many switches the unsaved changes flip; 0 when there are none. */
    count: number
    /** What the changes do, e.g. "OpenAI: 12 of 94 models · Groq on". */
    summary: string
    /** When nothing is unsaved: when and by whom the list was saved. */
    lastSaved: string
    /** The draft switches every vendor off, which saves as "every vendor visible". */
    noVendorOn: boolean
    saving: boolean
    onDiscard: () => void
    onSave: () => void
    phone?: boolean
}

/** The page's sticky last line: what is unsaved, Discard and Save. */
export default function SaveBar({ count, summary, lastSaved, noVendorOn, saving, onDiscard, onSave, phone = false }: SaveBarProps) {
    const dirty = count > 0
    const detail = dirty
        ? noVendorOn ? 'No vendor switched on: saving keeps every vendor visible.' : summary
        : lastSaved
    return (
        <div className={styles.saveBar} role="region" aria-label="Unsaved changes" data-testid="save-bar">
            {!phone && <Icon src={ICONS.EDIT} size={14} className={styles.saveIcon} />}
            <span className={styles.saveTitle} data-testid="save-bar-title">
                {dirty ? `${plural(count, 'unsaved change', 'unsaved changes')}` : 'No unsaved changes'}
            </span>
            {(!phone || !dirty || noVendorOn) && detail && <span className={styles.saveDetail} data-testid="save-bar-detail">{detail}</span>}
            <span className={styles.spacer} />
            <PillButton label="Discard" variant="secondary" size="sm" disabled={!dirty || saving} onClick={onDiscard} data-testid="allowlist-discard" />
            <PillButton
                label={saving ? 'Saving…' : phone ? 'Save' : 'Save allowlist'}
                size="sm"
                disabled={!dirty || saving}
                onClick={onSave}
                data-testid="allowlist-save"
            />
        </div>
    )
}
