import React from 'react';
import { render, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router';

// variables prefixed with 'mock' are allowed in jest.mock
const mockNavigate = jest.fn();

jest.mock('../config/env', () => ({
    config: {
        auth0: { domain: 'd', clientId: 'c', audience: 'a', configured: true },
        backend: { baseUrl: 'b' },
        desktop: { signInCallback: 'http://127.0.0.1:47103/callback' },
    }
}));

// We use a local variable to capture the callback
let capturedOnRedirect: any = null;
let capturedAuthorizationParams: any = null;

jest.mock('@auth0/auth0-react', () => {
    const React = require('react');
    return {
        Auth0Provider: (props: any) => {
            capturedOnRedirect = props.onRedirectCallback;
            capturedAuthorizationParams = props.authorizationParams;
            return React.createElement('div', null, props.children);
        },
        useAuth0: () => ({
            isAuthenticated: true,
            user: { name: 'Test User' },
            getAccessTokenSilently: jest.fn().mockResolvedValue('token'),
        }),
    };
});

jest.mock('react-router', () => ({
    ...jest.requireActual('react-router'),
    useNavigate: () => mockNavigate,
}));

// Mock providers to avoid complexity
jest.mock('../context/AuthContext', () => ({
  AuthProvider: ({ children }: any) => children,
  useAuth: () => ({ isLoading: false }),
}));
jest.mock('../context/ThemeContext', () => ({ ThemeProvider: ({ children }: any) => children }));
jest.mock('../AppContent', () => () => null);

import App from '../App';

describe('App Redirection', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        capturedOnRedirect = null;
        capturedAuthorizationParams = null;
    });

    test('a browser signs in back to this site', () => {
        render(<MemoryRouter><App /></MemoryRouter>);
        expect(capturedAuthorizationParams.redirect_uri).toBe(window.location.origin);
    });

    test("the Mac app signs in through the browser, back to the Mac app's return page", () => {
        const userAgent = jest.spyOn(window.navigator, 'userAgent', 'get')
            .mockReturnValue('Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36 GenflowlyDesktop/0.1.0 runner/7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f');
        try {
            render(<MemoryRouter><App /></MemoryRouter>);
            expect(capturedAuthorizationParams.redirect_uri).toBe('http://127.0.0.1:47103/callback');
        } finally {
            userAgent.mockRestore();
        }
    });

    test('onRedirectCallback navigates to returnTo if provided', () => {
        render(
            <MemoryRouter>
                <App />
            </MemoryRouter>
        );
        
        expect(capturedOnRedirect).toBeDefined();
        
        act(() => {
            capturedOnRedirect({ returnTo: '/custom-path' });
        });
        
        expect(mockNavigate).toHaveBeenCalledWith('/custom-path');
    });

    test('onRedirectCallback passes returnState on as location state', () => {
        render(
            <MemoryRouter>
                <App />
            </MemoryRouter>
        );

        act(() => {
            capturedOnRedirect({ returnTo: '/chat', returnState: { openMobileMenu: true } });
        });

        expect(mockNavigate).toHaveBeenCalledWith('/chat', { state: { openMobileMenu: true } });
    });

    test('onRedirectCallback navigates to current pathname if returnTo is missing', () => {
        render(
            <MemoryRouter>
                <App />
            </MemoryRouter>
        );
        
        const originalLocation = window.location;
        Object.defineProperty(window, 'location', {
            configurable: true,
            writable: true,
            value: { ...originalLocation, pathname: '/current-path' },
        });

        act(() => {
            capturedOnRedirect({});
        });
        
        expect(mockNavigate).toHaveBeenCalledWith('/current-path');

        Object.defineProperty(window, 'location', {
            configurable: true,
            value: originalLocation,
        });
    });
});
