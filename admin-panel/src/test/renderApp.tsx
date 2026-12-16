import { render } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import App from '../App'
import { ThemeProvider } from '../shell/ThemeContext'
import { setPhoneWidth } from './viewport'

/** The whole signed-in panel at [path], as main.tsx mounts it (Auth0 is mocked in setup.ts). */
export function renderApp(path: string, { phone = false }: { phone?: boolean } = {}) {
    setPhoneWidth(phone)
    const user = userEvent.setup()
    const view = render(
        <ThemeProvider>
            <MemoryRouter initialEntries={[path]}>
                <App />
            </MemoryRouter>
        </ThemeProvider>
    )
    return { user, ...view }
}
