// Stylesheets first: the panel's own CSS modules then load after the library's and win ties
import '@genflowly/component-library/dist/main.css'
import './shell/base.css'
import React from 'react'
import ReactDOM from 'react-dom/client'
import { Auth0Provider } from '@auth0/auth0-react'
import { BrowserRouter } from 'react-router-dom'
import './i18n'
import App from './App'
import { auth0ProviderOptions } from './config/auth0'
import { forgetStoredTokens } from './config/auth0Storage'
import { config } from './config/env'
import { ThemeProvider, applyStoredTheme } from './shell/ThemeContext'

forgetStoredTokens(config.auth0.cacheLocation)
applyStoredTheme()

ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <Auth0Provider {...auth0ProviderOptions(window.location.origin)}>
            <ThemeProvider>
                <BrowserRouter>
                    <App />
                </BrowserRouter>
            </ThemeProvider>
        </Auth0Provider>
    </React.StrictMode>
)
