import { createContext, ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { TypedConfirmDialog } from '@genflowly/component-library'

export interface ConfirmOptions {
    title: string
    /** What will happen, in a sentence or a short list. */
    message: ReactNode
    /** The word to type before the action can run, e.g. "DELETE". */
    confirmWord: string
    confirmLabel: string
    cancelLabel?: string
    /** Red confirm button. @default true */
    danger?: boolean
}

type Confirm = (options: ConfirmOptions) => Promise<boolean>

const ConfirmContext = createContext<Confirm | null>(null)

interface Pending {
    options: ConfirmOptions
    resolve: (confirmed: boolean) => void
}

/**
 * The panel's only confirmation: the library's typed confirm dialog. `confirm(...)` opens it and
 * resolves true once the word is typed and confirmed, false when it is dismissed.
 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
    const [pending, setPending] = useState<Pending | null>(null)
    const pendingRef = useRef<Pending | null>(null)

    const settle = useCallback((confirmed: boolean) => {
        const current = pendingRef.current
        pendingRef.current = null
        setPending(null)
        current?.resolve(confirmed)
    }, [])

    const confirm = useCallback<Confirm>((options) => new Promise<boolean>((resolve) => {
        pendingRef.current?.resolve(false)
        const next = { options, resolve }
        pendingRef.current = next
        setPending(next)
    }), [])

    useEffect(() => () => pendingRef.current?.resolve(false), [])

    const options = pending?.options
    return (
        <ConfirmContext.Provider value={confirm}>
            {children}
            <TypedConfirmDialog
                isOpen={pending != null}
                onClose={() => settle(false)}
                onConfirm={() => settle(true)}
                title={options?.title ?? ''}
                message={options?.message ?? null}
                confirmWord={options?.confirmWord ?? ''}
                inputLabel={options ? `Type ${options.confirmWord} to confirm` : ''}
                confirmLabel={options?.confirmLabel ?? ''}
                cancelLabel={options?.cancelLabel ?? 'Cancel'}
                danger={options?.danger ?? true}
                data-testid="confirm-dialog"
            />
        </ConfirmContext.Provider>
    )
}

export function useConfirm(): Confirm {
    const context = useContext(ConfirmContext)
    if (!context) throw new Error('useConfirm must be used within a ConfirmProvider')
    return context
}
