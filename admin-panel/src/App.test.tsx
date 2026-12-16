import { describe, expect, it } from 'vitest'
import { screen } from '@testing-library/react'
import { auth0State } from './test/auth0Mock'
import { mockApi } from './test/fetchMock'
import { renderApp } from './test/renderApp'

describe('signed out', () => {
    it('offers Sign in and calls no API', async () => {
        auth0State.isAuthenticated = false
        const fetchMock = mockApi({})
        const { user } = renderApp('/reports')

        expect(screen.getByTestId('sign-in-page')).toHaveTextContent('Admin panel')
        expect(screen.getByTestId('sign-in-page')).toHaveTextContent('Backend api-development.genflowly.com')
        await user.click(screen.getByRole('button', { name: 'Sign in' }))
        expect(auth0State.loginWithRedirect).toHaveBeenCalled()
        expect(screen.queryByTestId('admin-shell')).not.toBeInTheDocument()
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it('explains a failed sign-in and offers another account', async () => {
        auth0State.isAuthenticated = false
        auth0State.error = new Error('access_denied')
        mockApi({})
        const { user } = renderApp('/reports')

        expect(screen.getByText('Sign-in failed: access_denied')).toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: 'Sign in with a different account' }))
        expect(auth0State.logout).toHaveBeenCalledWith({ logoutParams: { returnTo: window.location.origin } })
    })

    it('lets the theme be chosen before signing in, and drops the navbar on a phone', async () => {
        auth0State.isAuthenticated = false
        mockApi({})
        const { user, unmount } = renderApp('/')

        expect(screen.queryByTestId('user-avatar-button')).not.toBeInTheDocument()
        await user.click(screen.getByTestId('theme-toggle-dark'))
        expect(document.documentElement).toHaveAttribute('data-theme', 'dark')
        unmount()

        renderApp('/', { phone: true })
        expect(screen.queryByTestId('navbar')).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    })
})
