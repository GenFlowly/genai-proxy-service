import React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import '@testing-library/jest-dom'
import LandingPage from '../../../pages/LandingPage/LandingPage'
import { useAuth } from '../../../context/AuthContext'
import { config } from '../../../config/env'
import { endpoints } from '../../../config/endpoints'

jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }))
jest.mock('../../../context/LayoutContext', () => ({
    useLayout: () => ({ toggleRightSidebar: jest.fn(), setLeftSidebarExpanded: jest.fn() }),
}))
jest.mock('../../../components/common/ThemeToggle/ThemeToggle', () => () => <div data-testid="theme-toggle-mock" />)
jest.mock('../../../config/env', () => ({
    config: {
        backend: { baseUrl: 'https://api.example.test' },
        landing: { githubUrl: 'https://github.example.test/repo', iosAppUrl: '', agentImprovementPercent: '' },
    },
}))

const mockLogin = jest.fn()
const signedOut = { isAuthenticated: false, isSessionAuthenticated: false, isOnboarding: false, user: null, loginWithRedirect: mockLogin }

function renderPage() {
    return render(
        <MemoryRouter initialEntries={['/']}>
            <LandingPage />
        </MemoryRouter>
    )
}

describe('LandingPage', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        ;(useAuth as jest.Mock).mockReturnValue(signedOut)
        config.landing.agentImprovementPercent = ''
        config.landing.iosAppUrl = ''
    })

    test('opens on the brand headline with sign-in and download', () => {
        renderPage()
        const headline = screen.getByRole('heading', { level: 1 })
        expect(headline).toHaveTextContent('One prompt.Many models.Evaluate all.')
        expect(screen.getByTestId('landing-login')).toHaveTextContent('Log in or register')
        expect(screen.getByTestId('landing-download-hero')).toHaveTextContent('Download for macOS')
        expect(document.title).toBe('Unbiase AI')
    })

    test('the navbar is the app\'s, with Login and links to the sections', () => {
        renderPage()
        expect(screen.getByTestId('login-button')).toBeInTheDocument()
        expect(screen.queryByTestId('navbar-menu')).not.toBeInTheDocument()
        expect(screen.queryByTestId('mobile-right-sidebar-toggle')).not.toBeInTheDocument()
        const nav = screen.getByTestId('landing-nav')
        for (const id of ['thinking', 'agents', 'privacy', 'memory', 'mac']) {
            expect(within(nav).getByTestId(`landing-nav-${id}`)).toHaveAttribute('href', `#${id}`)
        }
    })

    test('every sign-in control goes to Auth0', () => {
        renderPage()
        fireEvent.click(screen.getByTestId('login-button'))
        fireEvent.click(screen.getByTestId('landing-login'))
        fireEvent.click(screen.getByTestId('landing-login-closing'))
        fireEvent.click(screen.getByTestId('landing-footer-sign-in'))
        expect(mockLogin).toHaveBeenCalledTimes(4)
    })

    test('while /onboard is in flight no Login call to action shows', () => {
        ;(useAuth as jest.Mock).mockReturnValue({ ...signedOut, isOnboarding: true })
        renderPage()
        expect(screen.queryByTestId('landing-login')).not.toBeInTheDocument()
        expect(screen.queryByTestId('landing-login-closing')).not.toBeInTheDocument()
        expect(screen.queryByTestId('login-button')).not.toBeInTheDocument()
    })

    test('every download link is the API\'s latest-DMG route on the configured backend', () => {
        renderPage()
        expect(endpoints.desktopDownload).toBe('https://api.example.test/api/v1/desktop/releases/download')
        for (const id of ['landing-download-hero', 'landing-download-mac', 'landing-download-closing']) {
            expect(screen.getByTestId(id)).toHaveAttribute('href', endpoints.desktopDownload)
        }
        expect(screen.getByTestId('landing-download-mac')).toHaveTextContent('Download Unbiase Code')
        expect(screen.getByText(/Unbiase Code\.dmg · macOS 13 or later/)).toBeInTheDocument()
    })

    test('the four feature sections carry their lines', () => {
        renderPage()
        expect(screen.getByRole('heading', { name: "AI that doesn't kill your curiosity." })).toBeInTheDocument()
        expect(screen.getByText("AI that doesn't make you dumb.")).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Pro-level fine-tuning for your agents.' })).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Your prompts, your keys, your server if you want.' })).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Control what AI remembers about you, why and how.' })).toBeInTheDocument()
        expect(screen.getByText('See how AI is using your memories.')).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Coding agents as a step in your agents.' })).toBeInTheDocument()
    })

    test('the Agent maker percentage stays out until it is measured', () => {
        const { unmount } = renderPage()
        expect(screen.queryByText(/better responses than regular consumer apps/)).not.toBeInTheDocument()
        unmount()

        config.landing.agentImprovementPercent = '12'
        renderPage()
        expect(screen.getByText('12% better responses than regular consumer apps using the same models.')).toBeInTheDocument()
    })

    test('the privacy cards: five points, Open source linking to the configured GitHub', () => {
        renderPage()
        for (const title of ['Open source', 'No ads', 'No data sales', 'No training', 'BYOK, natively']) {
            expect(screen.getByRole('heading', { level: 3, name: title })).toBeInTheDocument()
        }
        expect(screen.getByTestId('landing-privacy-github')).toHaveAttribute('href', 'https://github.example.test/repo')
        expect(screen.getByText('Your data will never be shared or sold to 3rd parties.')).toBeInTheDocument()
        expect(screen.getByTestId('landing-privacy-noAds')).toHaveTextContent(/^No ads$/)
    })

    test('the drawings are decorative, each with a spoken line instead', () => {
        renderPage()
        for (const id of ['landing-chat-preview', 'landing-thinking-panel', 'landing-agents-panel', 'landing-memory-panel', 'landing-mac-window']) {
            expect(screen.getByTestId(id)).toHaveAttribute('aria-hidden', 'true')
        }
        expect(screen.getByText('A prompt answered by three models side by side, with the cost of each answer.')).toBeInTheDocument()
        expect(screen.getByTestId('landing-preview-openai')).toHaveTextContent('GPT-5.4 · OpenAI')
        expect(screen.getByTestId('landing-preview-xai')).toHaveTextContent('$0.006')
    })

    test('the footer links: GitHub and the iPhone app only when configured', () => {
        const { unmount } = renderPage()
        expect(screen.getByTestId('landing-footer-github')).toHaveAttribute('href', 'https://github.example.test/repo')
        expect(screen.getByTestId('landing-footer-privacy-policy')).toHaveAttribute('href', '/privacy-policy')
        expect(screen.getByTestId('landing-footer-support')).toHaveAttribute('href', '/support')
        expect(screen.queryByTestId('landing-footer-iphone')).not.toBeInTheDocument()
        expect(screen.getByText(`© ${new Date().getFullYear()} Unbiase AI`)).toBeInTheDocument()
        unmount()

        config.landing.iosAppUrl = 'https://apps.example.test/unbiase'
        renderPage()
        expect(screen.getByTestId('landing-footer-iphone')).toHaveAttribute('href', 'https://apps.example.test/unbiase')
    })
})
