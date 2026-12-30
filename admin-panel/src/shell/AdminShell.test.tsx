import { beforeEach, describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { clearEtagCache, setAccessTokenSource } from '../api/client'
import AdminShell from './AdminShell'
import AdminPage from './AdminPage'
import { ConfirmProvider } from './ConfirmContext'
import { ThemeProvider } from './ThemeContext'
import { ToastProvider } from './ToastContext'
import { adminRoutes } from '../test/fixtures'
import { callsTo, mockApi } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'
import { auth0State, TEST_TOKEN } from '../test/auth0Mock'

/** Every page the panel has, the heading or crumb it shows, and its breadcrumb. */
const PAGES: { path: string; title: string; crumbs: string[]; row: string }[] = [
    { path: '/overview', title: 'Overview', crumbs: ['Overview'], row: 'overview' },
    { path: '/customers', title: 'Customers', crumbs: ['Customers'], row: 'customers' },
    { path: '/system-api-keys', title: 'LLM keys', crumbs: ['System API keys', 'LLM'], row: 'keys-llm' },
    { path: '/system-api-keys/embeddings', title: 'Embedding keys', crumbs: ['System API keys', 'Embeddings'], row: 'keys-embeddings' },
    { path: '/vendor-allowlist', title: 'Vendor allowlist', crumbs: ['Providers', 'Vendor allowlist'], row: 'vendor-allowlist' },
    { path: '/usage-rate-card', title: 'Usage rate card', crumbs: ['Usage rate card'], row: 'usage-rate-card' },
    { path: '/reports', title: 'Reports', crumbs: ['Reports'], row: 'reports' },
    { path: '/maintenance', title: 'Maintenance', crumbs: ['Maintenance'], row: 'maintenance' },
    { path: '/mappings', title: 'Default actions', crumbs: ['Agents', 'Default actions'], row: 'default-actions' },
]

/** List pages: a sub-bar under the crumbs takes the heading's place. */
const SUB_BAR_PAGES: { path: string; subBar: string; crumbs: string[]; row: string }[] = [
    { path: '/default-agents', subBar: 'agents-sub-bar', crumbs: ['Agents', 'Agents'], row: 'agents' },
    { path: '/instructions', subBar: 'instructions-sub-bar', crumbs: ['Instructions'], row: 'instructions' },
]

const EDITORS: { path: string; crumbs: string[]; row: string }[] = [
    { path: '/customers/CU20EA760EBA18', crumbs: ['Customers', 'steven@privaterelay.appleid.com'], row: 'customers' },
    { path: '/instructions/INS1', crumbs: ['Instructions', 'Persona creator'], row: 'instructions' },
    { path: '/instructions/new', crumbs: ['Instructions', 'New public instruction'], row: 'instructions' },
    { path: '/default-agents/default-graph', crumbs: ['Agents', 'Agents', 'Agent Loop v3'], row: 'agents' },
    { path: '/default-agents/agent/GRPTITLE', crumbs: ['Agents', 'Agents', 'Title maker'], row: 'agents' },
]

async function crumbLabels(): Promise<string[]> {
    const nav = await screen.findByTestId('breadcrumbs')
    return Array.from(nav.querySelectorAll('a, span > span'))
        .map((node) => node.textContent ?? '')
        .filter((label) => label !== '')
}

describe('the admin shell', () => {
    beforeEach(() => {
        clearEtagCache()
        mockApi(adminRoutes())
    })

    it.each(PAGES)('renders $path inside the layout with its title and crumbs', async ({ path, title, crumbs, row }) => {
        renderApp(path)

        const shell = await screen.findByTestId('admin-shell')
        expect(within(shell).getByTestId('navbar')).toBeInTheDocument()
        expect(within(shell).getByTestId('admin-sidebar')).toBeInTheDocument()
        const main = within(shell).getByTestId('admin-main')
        expect(await within(main).findByRole('heading', { level: 1, name: title })).toBeInTheDocument()
        await waitFor(async () => expect(await crumbLabels()).toEqual(crumbs))
        expect(screen.getByTestId(`nav-row-${row}`)).toHaveAttribute('aria-current', 'page')
    })

    it.each(SUB_BAR_PAGES)('renders the list at $path with its sub-bar and crumbs', async ({ path, subBar, crumbs, row }) => {
        renderApp(path)

        const main = within(await screen.findByTestId('admin-main'))
        expect(await main.findByTestId(subBar)).toBeInTheDocument()
        expect(main.queryByRole('heading', { level: 1 })).not.toBeInTheDocument()
        await waitFor(async () => expect(await crumbLabels()).toEqual(crumbs))
        expect(screen.getByTestId(`nav-row-${row}`)).toHaveAttribute('aria-current', 'page')
    })

    it.each(EDITORS)('renders the editor at $path inside the layout', async ({ path, crumbs, row }) => {
        renderApp(path)

        await screen.findByTestId('admin-shell')
        await waitFor(async () => expect(await crumbLabels()).toEqual(crumbs))
        expect(screen.getByTestId(`nav-row-${row}`)).toHaveAttribute('aria-current', 'page')
    })

    it('redirects old and unknown URLs where their pages live now', async () => {
        renderApp('/default-agents/mappings')
        expect(await screen.findByRole('heading', { level: 1, name: 'Default actions' })).toBeInTheDocument()
    })

    it('opens on the Overview, also for an unknown URL', async () => {
        renderApp('/somewhere-else')
        expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument()
        expect(screen.getByTestId('nav-row-overview')).toHaveAttribute('aria-current', 'page')
    })

    it('shows only the rows with a page, and the open report count beside Reports', async () => {
        renderApp('/system-api-keys')
        await screen.findByTestId('admin-shell')

        for (const hidden of ['keys-connectors']) {
            expect(screen.queryByTestId(`nav-row-${hidden}`)).not.toBeInTheDocument()
        }
        expect(await screen.findByTestId('nav-count-reports')).toHaveTextContent('3')
    })

    it('navigates from a sidebar row, and filters rows from the search field', async () => {
        const { user } = renderApp('/system-api-keys')
        await user.click(await screen.findByTestId('nav-row-usage-rate-card'))
        expect(await screen.findByRole('heading', { level: 1, name: 'Usage rate card' })).toBeInTheDocument()

        await user.type(screen.getByTestId('admin-sidebar-search'), 'allow')
        expect(screen.getByTestId('nav-row-vendor-allowlist')).toBeInTheDocument()
        expect(screen.queryByTestId('nav-row-reports')).not.toBeInTheDocument()
    })

    it('puts Sign out behind the avatar', async () => {
        const { user } = renderApp('/reports')
        expect(screen.queryByTestId('sign-out')).not.toBeInTheDocument()
        await user.click(await screen.findByTestId('user-avatar-button'))
        expect(screen.getByTestId('account-menu')).toHaveTextContent('admin@genflowly.com')
        await user.click(screen.getByTestId('sign-out'))
        await waitFor(() => expect(auth0State.logout).toHaveBeenCalledWith({ logoutParams: { returnTo: window.location.origin } }))
        expect(auth0State.revokeRefreshToken).toHaveBeenCalled()
        expect(screen.getByTestId('signing-out')).toBeInTheDocument()
    })

    it('switches and remembers the theme the way the web app does', async () => {
        const { user } = renderApp('/reports')
        await user.click(await screen.findByTestId('theme-toggle-dark'))
        expect(document.documentElement).toHaveAttribute('data-theme', 'dark')
        expect(localStorage.getItem('theme')).toBe('dark')
        await user.click(screen.getByTestId('theme-toggle-light'))
        expect(document.documentElement).toHaveAttribute('data-theme', 'light')
        expect(localStorage.getItem('theme')).toBe('light')
    })

    it('waits for onboarding on the first sign-in only', async () => {
        const fetchMock = mockApi(adminRoutes())
        const first = renderApp('/reports')
        await screen.findByTestId('admin-shell')
        const onboard = callsTo(fetchMock, 'POST', '/api/v1/onboard')
        expect(onboard).toHaveLength(1)
        expect(onboard[0].body).toMatchObject({ client: 'ADMIN_PANEL', sub: 'auth0|admin-test' })
        expect(localStorage.getItem('adminOnboardedSub')).toBe('auth0|admin-test')
        first.unmount()

        renderApp('/reports')
        expect(screen.getByTestId('admin-shell')).toBeInTheDocument()
    })
})

describe('the right dock', () => {
    it('holds the cards a page gives it, beside the main panel, and is gone without them', async () => {
        mockApi(adminRoutes())
        setAccessTokenSource(async () => TEST_TOKEN)
        const page = (dock?: string) => (
            <ThemeProvider>
                <MemoryRouter initialEntries={['/reports']}>
                    <ToastProvider>
                        <QueryClientProvider client={new QueryClient()}>
                            <ConfirmProvider>
                                <AdminShell>
                                    <AdminPage title="Docked" dock={dock ? <div>{dock}</div> : undefined}>Body</AdminPage>
                                </AdminShell>
                            </ConfirmProvider>
                        </QueryClientProvider>
                    </ToastProvider>
                </MemoryRouter>
            </ThemeProvider>
        )
        const view = render(page('Details card'))
        const dock = screen.getByTestId('admin-dock')
        expect(await within(dock).findByText('Details card')).toBeInTheDocument()
        expect(dock).toBeVisible()
        // Cards that don't all fit keep their height, and the dock scrolls.
        expect(getComputedStyle(dock).overflowY).toBe('auto')
        expect(getComputedStyle(dock.firstElementChild!).flexShrink).toBe('0')
        expect(within(screen.getByTestId('admin-main')).queryByText('Details card')).not.toBeInTheDocument()

        view.rerender(page())
        await waitFor(() => expect(screen.getByTestId('admin-dock')).not.toBeVisible())
    })
})

describe('the admin shell on a phone', () => {
    beforeEach(() => {
        clearEtagCache()
        mockApi(adminRoutes())
    })

    it('shows the floating header with the page title and section, not the sidebar', async () => {
        renderApp('/system-api-keys', { phone: true })
        await screen.findByTestId('admin-shell-phone')
        expect(screen.queryByTestId('admin-sidebar')).not.toBeInTheDocument()
        expect(screen.queryByTestId('navbar')).not.toBeInTheDocument()
        await waitFor(() => expect(screen.getByTestId('mobile-header-title')).toHaveTextContent('LLM keys'))
        expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('System API keys')
    })

    it('opens the full-screen menu with the same cards, the stage line and Sign out', async () => {
        const { user } = renderApp('/reports', { phone: true })
        await user.click(await screen.findByTestId('mobile-header-menu-toggle'))
        const menu = screen.getByTestId('phone-menu')
        for (const card of ['admin', 'system-api-keys', 'providers', 'agents']) {
            expect(within(menu).getByTestId(`nav-card-${card}`)).toBeInTheDocument()
        }
        expect(within(menu).getByTestId('phone-menu-stage')).toHaveTextContent('api-development.genflowly.com')
        await user.click(within(menu).getByTestId('nav-row-vendor-allowlist'))
        expect(screen.queryByTestId('phone-menu')).not.toBeInTheDocument()
        await waitFor(() => expect(screen.getByTestId('mobile-header-title')).toHaveTextContent('Vendor allowlist'))
    })

    it('opens the page knowledge from the header info button', async () => {
        const { user } = renderApp('/usage-rate-card', { phone: true })
        await user.click(await screen.findByTestId('page-info-button'))
        expect(await screen.findByText('Priced at read time')).toBeInTheDocument()
    })

    it.each([
        ['/default-agents/agent/GRPTITLE', 'Agents'],
        ['/default-agents/default-graph', 'Agents'],
    ])('shows "Desktop screen needed" instead of the editor at %s', async (path, subject) => {
        const fetchMock = mockApi(adminRoutes())
        renderApp(path, { phone: true })
        const notice = await screen.findByTestId('desktop-only-notice')
        expect(notice).toHaveTextContent('Desktop screen needed')
        expect(notice).toHaveTextContent(`${subject} are edited on a desktop-sized screen.`)
        expect(callsTo(fetchMock, 'GET', '/api/v1/agents/GRPTITLE')).toHaveLength(0)
        expect(callsTo(fetchMock, 'GET', '/api/v1/admin/default-graph')).toHaveLength(0)
    })
})
