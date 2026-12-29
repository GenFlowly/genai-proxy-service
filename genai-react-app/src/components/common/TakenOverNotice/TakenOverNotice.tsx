import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useToast } from '../../../context/ToastContext'
import { wasTakenOver } from '../../../utils/signOut'

/**
 * Says on the page opened in place of another person's (utils/signOut.ts, leaveTakenOverTab) why it isn't theirs
 * any more, and that what they hadn't sent is gone. It stays until it is closed: nobody may be looking. Renders nothing.
 */
export function TakenOverNotice(): null {
    const { showToast } = useToast()
    const { t } = useTranslation()
    useEffect(() => {
        if (wasTakenOver()) showToast(t('toasts.auth.takenOver'), { sticky: true })
    }, [showToast, t])
    return null
}
