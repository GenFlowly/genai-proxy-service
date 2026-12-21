import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../../api/client'

/** The proxy's codes for a refused key: the vendor said no, or it isn't shaped like a key. */
const REFUSED_KEY_CODES = new Set(['ADMIN_KEY_REJECTED', 'ADMIN_KEY_API_KEY_INVALID'])

/** Whether [error] refused the pasted key itself, rather than failing for another reason. */
export function isRefusedKey(error: unknown): boolean {
    return error instanceof ApiError && error.code != null && REFUSED_KEY_CODES.has(error.code)
}

/**
 * Gives a form's key field back after a refused key. The form clears the key and calls
 * `refused`; once the check is over (the field is disabled while it runs, which drops its focus)
 * the field takes the focus again, so the admin can paste another key without closing the form.
 */
export function useKeyFieldReset(saving: boolean, fieldTestId: string) {
    const formRef = useRef<HTMLFormElement>(null)
    const [refusals, setRefusals] = useState(0)

    useEffect(() => {
        if (refusals === 0 || saving) return
        formRef.current?.querySelector<HTMLInputElement>(`[data-testid="${fieldTestId}"]`)?.focus()
    }, [refusals, saving, fieldTestId])

    return { formRef, refused: () => setRefusals((count) => count + 1) }
}
