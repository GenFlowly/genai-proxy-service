import React from 'react'
import { render, RenderResult } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { SettingsShellContext, SettingsShellValue } from './SettingsShellContext'
import type { MacBridge } from '../../utils/macBridge'

/** Renders one settings page the way the shell does: in a router, with the shell context. */
export function renderSettingsPage(
    ui: React.ReactElement,
    { narrow = false, path = '/settings', shell = {} }: { narrow?: boolean; path?: string; shell?: Partial<SettingsShellValue> } = {}
): RenderResult {
    const value: SettingsShellValue = {
        narrow,
        infoOpen: false,
        openInfo: jest.fn(),
        closeInfo: jest.fn(),
        setHeader: jest.fn(),
        ...shell,
    }
    return render(
        <MemoryRouter initialEntries={[path]}>
            <SettingsShellContext.Provider value={value}>{ui}</SettingsShellContext.Provider>
        </MemoryRouter>
    )
}

/** Puts a fake Mac app bridge on window, as the Mac app's preload does. Take it off with `removeMacBridge`. */
export function installMacBridge(overrides: Partial<MacBridge> = {}): MacBridge {
    const bridge: MacBridge = {
        version: 1,
        localSecrets: jest.fn().mockResolvedValue({}),
        setLocalSecret: jest.fn().mockResolvedValue(true),
        forgetLocalSecret: jest.fn().mockResolvedValue(undefined),
        testLocalServer: jest.fn().mockResolvedValue({ tools: [], reported: true }),
        folders: jest.fn().mockResolvedValue([]),
        changeFolder: jest.fn().mockResolvedValue(true),
        forgetFolder: jest.fn().mockResolvedValue(undefined),
        ...overrides,
    }
    ;(window as { unbiaseCode?: MacBridge }).unbiaseCode = bridge
    return bridge
}

export function removeMacBridge(): void {
    delete (window as { unbiaseCode?: MacBridge }).unbiaseCode
}
