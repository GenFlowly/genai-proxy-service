import React, { createContext, useContext, useState, useCallback, ReactNode } from 'react'
import { Toast, ToastContainer, ToastMessage } from '@genflowly/component-library'

/** How long a toast shows, or its buttons and whether it stays until one of them, or its close button, is pressed. */
export type ToastOptions = Pick<ToastMessage, 'duration' | 'actions' | 'sticky'>

interface ToastContextType {
    /** Shows a toast and returns its id, for `dismissToast`. */
    showToast: (message: string, durationOrOptions?: number | ToastOptions) => string
    dismissToast: (id: string) => void
}

const ToastContext = createContext<ToastContextType | null>(null)

export const ToastProvider = ({ children }: { children: ReactNode }) => {
    const [toasts, setToasts] = useState<ToastMessage[]>([])

    const showToast = useCallback((message: string, durationOrOptions?: number | ToastOptions) => {
        const id = Date.now().toString() + Math.random().toString(36).substring(2)
        const options = typeof durationOrOptions === 'number' ? { duration: durationOrOptions } : durationOrOptions
        setToasts((prev) => [...prev, { id, message, ...options }])
        return id
    }, [])

    const removeToast = useCallback((id: string) => {
        setToasts((prev) => prev.filter((t) => t.id !== id))
    }, [])

    return (
        <ToastContext.Provider value={{ showToast, dismissToast: removeToast }}>
            {children}
            <ToastContainer>
                {toasts.map((toast) => (
                    <Toast
                        key={toast.id}
                        toast={toast}
                        onRemove={removeToast}
                    />
                ))}
            </ToastContainer>
        </ToastContext.Provider>
    )
}

export const useToast = (): ToastContextType => {
    const context = useContext(ToastContext)
    if (!context) {
        throw new Error('useToast must be used within a ToastProvider')
    }
    return context
}
