import React from 'react'
import { render } from '@testing-library/react'
import { useMacNotices } from './useMacNotices'
import { useToast } from '../context/ToastContext'
import type { MacNotice } from '../utils/macBridge'

jest.mock('../context/ToastContext')

const mockUseToast = useToast as jest.Mock

function Host(): null {
    useMacNotices()
    return null
}

describe('useMacNotices', () => {
    const showToast = jest.fn()
    const handlers = new Set<(notice: MacNotice) => void>()
    const stop = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        handlers.clear()
        mockUseToast.mockReturnValue({ showToast })
    })

    afterEach(() => {
        delete (window as { unbiaseCode?: unknown }).unbiaseCode
    })

    test('shows a Mac app notice in the app’s wording of its code, and lets go on unmount', () => {
        ;(window as { unbiaseCode?: unknown }).unbiaseCode = {
            version: 3,
            onNotice: (handler: (notice: MacNotice) => void) => {
                handlers.add(handler)
                return stop
            },
        }
        const { unmount } = render(<Host />)
        expect(handlers.size).toBe(1)

        handlers.forEach(handler => handler({ code: 'DEVICE_REVOKED', params: { account: 'Neel K' } }))
        expect(showToast).toHaveBeenCalledWith('This Mac was removed from Neel K. Its keys for that account were deleted.', { duration: 10000, acrossAccounts: true })

        handlers.forEach(handler => handler({ code: 'SIGN_OUT_AFTER_SYNC', params: {} }))
        expect(showToast).toHaveBeenLastCalledWith('This Mac is still syncing. Signing out goes on as soon as that is done.', { duration: 10000, acrossAccounts: false })
        handlers.forEach(handler => handler({ code: 'SOMETHING_NEW' }))
        expect(showToast).toHaveBeenLastCalledWith('SOMETHING_NEW', { duration: 10000, acrossAccounts: false })

        unmount()
        expect(stop).toHaveBeenCalled()
    })

    test('does nothing outside the Mac app or in one without notices', () => {
        render(<Host />)
        ;(window as { unbiaseCode?: unknown }).unbiaseCode = { version: 3, identity: jest.fn() }
        render(<Host />)
        expect(showToast).not.toHaveBeenCalled()
    })
})
