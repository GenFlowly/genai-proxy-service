import React from 'react'
import { act, render, screen } from '@testing-library/react'
import { ConnectivityNotice } from './ConnectivityNotice'
import { ToastProvider } from '../../../context/ToastContext'
import { getConnectivity, setConnectivity } from '../../../stores/connectivityStore'
import type { MacConnectivity } from '../../../utils/macBridge'

const MAC_TEXT = 'No internet. Replies need your model provider; search, memory and notes still work here.'
const WEB_TEXT = "No internet. Nothing works until you're back online."

function installConnectivityBridge(initial: MacConnectivity) {
    const handlers = new Set<(state: MacConnectivity) => void>()
    ;(window as any).unbiaseCode = {
        version: 3,
        folders: jest.fn(),
        connectivity: jest.fn().mockResolvedValue(initial),
        onConnectivity: (handler: (state: MacConnectivity) => void) => {
            handlers.add(handler)
            return () => handlers.delete(handler)
        },
    }
    return (state: MacConnectivity) => handlers.forEach(handler => handler(state))
}

const renderNotice = () => render(<ToastProvider><ConnectivityNotice /></ToastProvider>)
const offline = () => document.documentElement.dataset.connectivity

describe('ConnectivityNotice', () => {
    afterEach(() => {
        delete (window as any).unbiaseCode
        setConnectivity({ internet: true, cloud: true })
    })

    test('on the Mac: losing the internet shows one toast in the Mac words and desaturates the app; it comes back with no toast', async () => {
        const send = installConnectivityBridge({ internet: true, cloud: true })
        renderNotice()
        await act(async () => { await Promise.resolve() })
        expect(offline()).toBeUndefined()

        act(() => send({ internet: false, cloud: false }))
        expect(screen.getByText(MAC_TEXT)).toBeInTheDocument()
        expect(offline()).toBe('offline')
        act(() => send({ internet: false, cloud: false }))
        expect(screen.getAllByText(MAC_TEXT)).toHaveLength(1)

        act(() => send({ internet: true, cloud: true }))
        expect(offline()).toBeUndefined()
        expect(screen.queryByText(MAC_TEXT)).not.toBeInTheDocument()
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })

    test('on the Mac: our cloud alone out of reach changes nothing here', async () => {
        const send = installConnectivityBridge({ internet: true, cloud: true })
        renderNotice()
        act(() => send({ internet: true, cloud: false }))
        expect(offline()).toBeUndefined()
        expect(screen.queryByText(MAC_TEXT)).not.toBeInTheDocument()
        expect(getConnectivity()).toEqual({ internet: true, cloud: false })
    })

    test('a Mac that starts without the internet says so at once', async () => {
        installConnectivityBridge({ internet: false, cloud: false })
        renderNotice()
        expect(await screen.findByText(MAC_TEXT)).toBeInTheDocument()
        expect(offline()).toBe('offline')
    })

    test('on the website the browser\'s offline event says nothing works until it is back', () => {
        renderNotice()
        act(() => { window.dispatchEvent(new Event('offline')) })
        expect(screen.getByText(WEB_TEXT)).toBeInTheDocument()
        expect(offline()).toBe('offline')
    })
})
