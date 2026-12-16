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
})
