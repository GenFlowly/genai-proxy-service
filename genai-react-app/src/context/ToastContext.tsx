import React, { createContext, useContext, useState, useCallback, useEffect, useMemo, useSyncExternalStore, ReactNode } from 'react'
import { Toast, ToastContainer, ToastMessage } from '@genflowly/component-library'
import { currentStay, hasLeftPage, isOfLeftAccount, onLeave } from '../utils/accountFetch'
import styles from './ToastContext.module.scss'

/**
 * How long a toast shows, or its buttons and whether it stays until one of them, or its close
 * button, is pressed; `progress` draws a bar under the message, from 0 to 1, or one that moves on
 * its own with null. `outcome` marks the notice of what became of a change (HostRefusalNotice).
 * `acrossAccounts`: a page's toast shows whoever is on the page by then, for what became of a sign-out or of an
 * account's data on this Mac.
 */
export type ToastOptions = Pick<ToastMessage, 'duration' | 'actions' | 'sticky'> & { progress?: number | null; outcome?: boolean; acrossAccounts?: boolean }

type ShownToast = ToastMessage & Pick<ToastOptions, 'outcome'>

/** [toasts] with [next]: the same words from the page whose change it was aren't shown beside the notice, whichever comes first. */
function withToast(toasts: ShownToast[], next: ShownToast): ShownToast[] {
    const repeats = (a: ShownToast, b: ShownToast) => !!a.outcome && !b.outcome && a.message === b.message
    if (toasts.some(shown => repeats(shown, next))) return toasts
    return [...toasts.filter(shown => !repeats(next, shown)), next]
}

interface ToastContextType {
    /**
     * Shows a toast and returns its id, for `dismissToast` and `updateToast`. The failure of a call whose account has
     * left the page is not shown, whichever page says it.
     */
    showToast: (message: string, durationOrOptions?: number | ToastOptions) => string
    /** Changes a showing toast's message and options in place; nothing happens once it's gone. */
    updateToast: (id: string, message: string, options?: ToastOptions) => void
    dismissToast: (id: string) => void
}

const ToastContext = createContext<ToastContextType | null>(null)

export const ToastProvider = ({ children }: { children: ReactNode }) => {
    const [toasts, setToasts] = useState<ShownToast[]>([])

    const showToast = useCallback((message: string, durationOrOptions?: number | ToastOptions) => {
        if (isOfLeftAccount(message)) return ''
        const id = Date.now().toString() + Math.random().toString(36).substring(2)
        const options = typeof durationOrOptions === 'number' ? { duration: durationOrOptions } : durationOrOptions
        setToasts((prev) => withToast(prev, { id, message, ...options }))
        return id
    }, [])

    const updateToast = useCallback((id: string, message: string, options: ToastOptions = {}) => {
        setToasts((prev) => prev.map((t) => (t.id === id ? { id, message, ...options } : t)))
    }, [])

    const removeToast = useCallback((id: string) => {
        setToasts((prev) => prev.filter((t) => t.id !== id))
    }, [])

    return (
        <ToastContext.Provider value={{ showToast, updateToast, dismissToast: removeToast }}>
            {children}
            {/* Above an open dialog (z-index 9999): what became of a press in one is said while it is still open. */}
            <div className={styles.notices} style={{ position: 'relative', zIndex: 10000 }}>
                <ToastContainer>
                    {toasts.map((toast) => (
                        <Toast
                            key={toast.id}
                            toast={toast}
                            onRemove={removeToast}
                        />
                    ))}
                </ToastContainer>
            </div>
        </ToastContext.Provider>
    )
}

/**
 * The toasts of the pages of one account, by its host token ('' where no host says who it is). Once that account
 * has left the page, what its pages say is not shown, also when it is back by then, and what they said goes with it: a
 * change that was done would read as failed there, since its answer is dropped (utils/accountFetch.ts). What became of
 * it is HostRefusalNotice's to say, which stands outside with the app's other notices.
 */
export const PageToasts = ({ account, children }: { account: string; children: ReactNode }) => {
    const { showToast, updateToast, dismissToast } = useToast()
    const stayNow = useCallback(() => account ? currentStay() : 0, [account])
    const stay = useSyncExternalStore(onLeave, stayNow)
    const page = useMemo(() => {
        const shown = new Set<string>()
        const toasts: ToastContextType = {
            showToast: (message, durationOrOptions) => {
                const across = typeof durationOrOptions === 'object' && durationOrOptions.acrossAccounts
                if (!across && (hasLeftPage(account) || stayNow() !== stay)) return ''
                const id = showToast(message, durationOrOptions)
                if (!across) shown.add(id)
                return id
            },
            updateToast,
            dismissToast,
        }
        return { shown, toasts }
    }, [account, stay, stayNow, showToast, updateToast, dismissToast])
    useEffect(() => () => page.shown.forEach(dismissToast), [page, dismissToast])
    return <ToastContext.Provider value={page.toasts}>{children}</ToastContext.Provider>
}

export const useToast = (): ToastContextType => {
    const context = useContext(ToastContext)
    if (!context) {
        throw new Error('useToast must be used within a ToastProvider')
    }
    return context
}
