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
        const providers = within(screen.getByRole('list', { name: 'Works with' })).getAllByRole('listitem')
        expect(providers.map(item => item.textContent)).toEqual(['OpenAI', 'Anthropic', 'Google', 'xAI'])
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
        expect(screen.getByText(/Unbiase Code\.dmg · macOS 14 or later · Apple silicon/)).toBeInTheDocument()
    })

    test('the feature sections carry their lines', () => {
        renderPage()
        expect(screen.getByRole('heading', { name: 'See how each answer was reached.' })).toBeInTheDocument()
        expect(screen.getByText('The thinking panel shows each search, source and memory behind a response, so you can verify it and learn from it.')).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Configure every step of your agents.' })).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Your prompts, your keys, your Mac if you want.' })).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Control what AI remembers about you, why and how.' })).toBeInTheDocument()
        expect(screen.getByText('See how AI is using your memories.')).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Put a coding agent to work inside every workflow.' })).toBeInTheDocument()
        expect(screen.getByText('Plan, approve, edit and test, then open the pull request, all from your Mac.')).toBeInTheDocument()
    })

    test('the Agent maker line adds the percentage only once it is measured', () => {
        const { unmount } = renderPage()
        expect(screen.getByText('Set the instruction, model, reasoning effort and tools for each step.')).toBeInTheDocument()
        expect(screen.queryByText(/better than consumer apps/)).not.toBeInTheDocument()
        unmount()

        config.landing.agentImprovementPercent = '12'
        renderPage()
        expect(screen.getByText('Set the instruction, model, reasoning effort and tools for each step. Responses are 12% better than consumer apps running the same models.')).toBeInTheDocument()
    })

    test('the privacy tiles: six points with their tags, Open source linking to the configured GitHub', () => {
        renderPage()
        for (const title of ['Open source', 'Your own API keys', 'Everything on your Mac', 'No ads', 'No data sales', 'No training']) {
            expect(screen.getByRole('heading', { level: 3, name: title })).toBeInTheDocument()
        }
        const openSource = screen.getByTestId('landing-privacy-github')
        expect(openSource).toHaveAttribute('href', 'https://github.example.test/repo')
        expect(within(openSource).getByText('Self-hosted')).toBeInTheDocument()
        expect(within(screen.getByTestId('landing-privacy-keys')).getByText('xAI')).toBeInTheDocument()
        expect(screen.getByText('We never sell or share your data with third parties.')).toBeInTheDocument()
        expect(screen.getByText('The app shows no advertising.')).toBeInTheDocument()
        expect(screen.getByTestId('landing-privacy-keys')).toHaveTextContent('keys stay on your Mac, encrypted')
        expect(screen.getByTestId('landing-privacy-onYourMac')).toHaveTextContent('Nothing goes to Unbiase AI except crash reports')
    })

    test('the drawings are decorative, each with a spoken line instead', () => {
        renderPage()
        for (const id of ['landing-thinking-panel', 'landing-agents-panel', 'landing-memory-panel', 'landing-mac-window']) {
            expect(screen.getByTestId(id)).toHaveAttribute('aria-hidden', 'true')
        }
        expect(screen.getByText(/A thinking panel listing the web search/)).toBeInTheDocument()
        const thinking = screen.getByTestId('landing-thinking-panel')
        expect(within(thinking).getByText('Web search')).toBeInTheDocument()
        expect(within(thinking).getByText('Response')).toBeInTheDocument()
        const editor = screen.getByTestId('landing-agents-panel')
        expect(within(editor).getByText('Reasoning effort')).toBeInTheDocument()
        expect(within(editor).getByText('Approval · pauses until you reply')).toBeInTheDocument()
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
