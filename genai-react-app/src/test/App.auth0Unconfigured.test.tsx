import React from 'react'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { MemoryRouter } from 'react-router'
import App from '../App'

let mockConfigured = false
jest.mock('../config/env', () => ({
    config: {
        auth0: { domain: '', clientId: '', audience: '', get configured() { return mockConfigured } },
        backend: { baseUrl: '' },
        support: { requestUrl: '' },
        desktop: { signInCallback: '' },
        host: { identity: '' },
        landing: { githubUrl: '', iosAppUrl: '', agentImprovementPercent: '' },
        sentry: { dsn: '', release: '' },
    },
}))

// The SDK's context without a provider: loading forever, as the real stub reports
jest.mock('@auth0/auth0-react', () => ({
    Auth0Provider: ({ children }: any) => <div data-testid="auth0-provider">{children}</div>,
    useAuth0: () => ({
        isAuthenticated: false,
        isLoading: true,
        user: undefined,
        loginWithRedirect: jest.fn(),
        logout: jest.fn(),
        getAccessTokenSilently: jest.fn(),
    }),
}))
// The app's content, reduced to what AuthContext says about the session
jest.mock('../AppContent', () => () => {
    const { useAuth } = require('../context/AuthContext')
    const auth = useAuth()
    return <div data-testid="auth-state">{auth.isLoading ? 'LOADING' : auth.isSignedOut ? 'SIGNED-OUT' : 'IN'}</div>
})

describe('App without an Auth0 application', () => {
    test('mounts no Auth0Provider, and the page is signed out rather than loading forever', () => {
        mockConfigured = false
        render(<MemoryRouter><App /></MemoryRouter>)
        expect(screen.queryByTestId('auth0-provider')).not.toBeInTheDocument()
        expect(screen.getByTestId('auth-state')).toHaveTextContent('SIGNED-OUT')
    })

    test('with one configured, the Auth0Provider wraps the app and its session check gates the page', () => {
        mockConfigured = true
        render(<MemoryRouter><App /></MemoryRouter>)
        expect(screen.getByTestId('auth0-provider')).toBeInTheDocument()
        expect(screen.getByTestId('auth-state')).toHaveTextContent('LOADING')
    })
})
