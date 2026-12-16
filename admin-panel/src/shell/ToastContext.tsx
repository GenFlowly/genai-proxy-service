import { createContext, ReactNode, useCallback, useContext, useMemo, useRef, useState } from 'react'
import { Toast, ToastContainer, ToastMessage } from '@genflowly/component-library'
import { ApiError } from '../api/client'

/** Long enough to read, or copy, a request id. */
const ERROR_TOAST_MS = 8000

interface ToastApi {
    /** A short confirmation that something happened ("Saved"). */
    showToast: (message: string, duration?: number) => void
    /** A failure: its English text, then the request id when the server sent one. */
    showError: (error: unknown, fallback?: string) => void
}

const ToastContext = createContext<ToastApi | null>(null)

/** The text an error toast shows for [error]. */
export function errorToastText(error: unknown, fallback = 'Something went wrong.'): string {
    const message = error instanceof Error && error.message ? error.message : fallback
    if (error instanceof ApiError && error.requestId) return `${message} · Request ID ${error.requestId}`
    return message
}

/**
 * The panel's only status channel: the library's toasts, stacked top right. A failure that is
 * already on screen (several reads failing the same way at once) shows once.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
    const [toasts, setToasts] = useState<(ToastMessage & { key: string })[]>([])
    const nextId = useRef(0)

    const push = useCallback((message: string, key: string, duration?: number) => {
        setToasts((current) => {
            if (current.some((toast) => toast.key === key)) return current
            nextId.current += 1
            return [...current, { id: `toast-${nextId.current}`, key, message, duration }]
        })
    }, [])

    const removeToast = useCallback((id: string) => {
        setToasts((current) => current.filter((toast) => toast.id !== id))
    }, [])

    const api = useMemo<ToastApi>(() => ({
        showToast: (message, duration) => push(message, `info:${message}`, duration),
        showError: (error, fallback) => {
            const base = error instanceof Error && error.message ? error.message : fallback ?? ''
            push(errorToastText(error, fallback), `error:${base}`, ERROR_TOAST_MS)
        },
    }), [push])

    return (
        <ToastContext.Provider value={api}>
            {children}
            <ToastContainer>
                {toasts.map((toast) => (
                    <Toast key={toast.id} toast={toast} onRemove={removeToast} data-testid="toast" />
                ))}
            </ToastContainer>
        </ToastContext.Provider>
    )
}

export function useToast(): ToastApi {
    const context = useContext(ToastContext)
    if (!context) throw new Error('useToast must be used within a ToastProvider')
    return context
}
