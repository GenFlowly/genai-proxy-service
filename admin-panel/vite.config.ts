/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * SVGs are never inlined: the library's Icon puts its src into an unquoted
 * CSS url(), and Vite's SVG data URIs contain quotes the browser rejects there.
 */
export const assetsInlineLimit = (filePath: string): boolean | undefined =>
    filePath.endsWith('.svg') ? false : undefined

export default defineConfig({
    plugins: [react()],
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
        // The table stylesheet is applied, so tests can check what keeps a wide table scrolling in its own box
        css: { include: [/AdminTable\.module\.css$/] },
        restoreMocks: true,
        unstubGlobals: true,
    },
})
