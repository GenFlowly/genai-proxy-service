/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { securityHeaders } from './src/config/securityHeaders.ts'

/**
 * SVGs are never inlined: the library's Icon puts its src into an unquoted
 * CSS url(), and Vite's SVG data URIs contain quotes the browser rejects there.
 */
export const assetsInlineLimit = (filePath: string): boolean | undefined =>
    filePath.endsWith('.svg') ? false : undefined

/** Emits the build's `_headers` for Cloudflare Pages, from the VITE_ settings the build read. */
export function securityHeadersPlugin(): Plugin {
    let env: Record<string, string | undefined> = {}
    return {
        name: 'security-headers',
        apply: 'build',
        configResolved(config) {
            env = config.env
        },
        generateBundle() {
            this.emitFile({ type: 'asset', fileName: '_headers', source: securityHeaders(env) })
        },
    }
}

export default defineConfig({
    plugins: [react(), securityHeadersPlugin()],
    build: {
        assetsInlineLimit,
    },
    server: {
        // The admin Auth0 application must list http://localhost:4000 as a callback and web origin
        port: 4000,
        strictPort: true,
    },
    test: {
        environment: 'jsdom',
        setupFiles: ['./src/test/setup.ts'],
        // Applied, so tests can check what scrolls: a wide table in its own box, and a dock with more cards than fit
        css: { include: [/Admin(Table|Shell)\.module\.css$/] },
        restoreMocks: true,
        unstubGlobals: true,
        alias: {
            // The library is CommonJS, so under Node it requires react-i18next's CommonJS build. The panel's
            // i18n loads that same build in tests, so the library reads the panel's strings as it does in the
            // browser bundle, where both share one copy.
            'react-i18next': decodeURIComponent(new URL('./node_modules/react-i18next/dist/commonjs/index.js', import.meta.url).pathname),
        },
    },
})
