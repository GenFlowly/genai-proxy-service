import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

/** The navbar as a build with [label] in VITE_ENV_LABEL renders it. */
async function renderNavbarBuiltWith(label: string | undefined) {
    vi.resetModules()
    if (label !== undefined) vi.stubEnv('VITE_ENV_LABEL', label)
    const { default: Navbar } = await import('./Navbar')
    const { ThemeProvider } = await import('./ThemeContext')
    render(
        <ThemeProvider>
            <MemoryRouter>
                <Navbar />
            </MemoryRouter>
        </ThemeProvider>
    )
}

describe('navbar', () => {
    afterEach(() => {
        vi.unstubAllEnvs()
    })

    it('shows the logo, the Admin tab, the theme toggle and the avatar', async () => {
        await renderNavbarBuiltWith(undefined)
        expect(screen.getByAltText('Genflowly')).toBeInTheDocument()
        expect(screen.getByTestId('navbar-tab-admin')).toHaveTextContent('Admin')
        expect(screen.getByTestId('theme-toggle')).toBeInTheDocument()
        expect(screen.getByTestId('user-avatar-button')).toBeInTheDocument()
    })

    it('shows the stage from the build environment', async () => {
        await renderNavbarBuiltWith('Development')
        expect(screen.getByTestId('env-pill')).toHaveTextContent('Development')
    })

    it('shows no pill when the build names no stage', async () => {
        await renderNavbarBuiltWith('')
        expect(screen.queryByTestId('env-pill')).not.toBeInTheDocument()
    })
})
