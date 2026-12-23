import React from 'react'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ImportedConversationsSettings } from './ImportedConversationsSettings'
import { buildTimeline } from './ImportedConversationDetail'
import { useToast } from '../../../../context/ToastContext'
import { installAgentDataBridge, installMacBridge, removeMacBridge, renderSettingsPage } from '../../settingsTestUtils'
import type { MacConversation, MacConversationDetail, MacDataCounts } from '../../../../utils/macBridge'

jest.mock('../../../../context/ToastContext')

const mockUseToast = useToast as jest.Mock

const counts = (over: Partial<MacDataCounts> = {}): MacDataCounts =>
    ({ conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 0, ...over })

const SUMMARY = {
    root: '/Users/nk/Library/Application Support/Unbiase Code/agent-data',
    workspaces: [
        { id: 'w1', path: '/Users/nk/code/website', names: ['website', 'site'], counts: counts({ conversations: 3 }), learnedNotes: 0 },
        { id: 'w0', path: null, names: [], counts: counts({ conversations: 1 }), learnedNotes: 0 },
    ],
    totals: counts({ conversations: 4 }),
}

const FIX_THE_BUILD: MacConversation = {
    id: 'c1',
    vendor: 'claude-code',
    vendorId: 'abc',
    folderId: 'w1',
    title: 'Fix the build',
    startedAt: '2026-12-19T12:00:00Z',
    endedAt: '2026-12-19T12:30:00Z',
    turns: 6,
    model: 'claude-opus-4',
    importedAt: '2026-12-20T12:00:00Z',
}
const ADD_TESTS: MacConversation = {
    id: 'c2',
    vendor: 'codex',
    vendorId: 'def',
    folderId: 'w0',
    title: 'Add tests',
    startedAt: '2026-12-18T12:00:00Z',
    endedAt: null,
    turns: 2,
    model: null,
    importedAt: '2026-12-20T12:00:00Z',
}

const DETAIL: MacConversationDetail = {
    conversation: FIX_THE_BUILD,
    turnCount: 2,
    eventCount: 10,
    turns: [
        { seq: 1, role: 'user', text: 'Please fix the build.\nIt fails on main.', at: '2026-12-19T12:00:00Z' },
        { seq: 2, role: 'assistant', text: 'Done. The tests pass now.', at: '2026-12-19T12:10:00Z' },
    ],
    events: [
        { seq: 1, at: '2026-12-19T12:01:00Z', event: { type: 'command', status: 'started', id: 'k1', command: 'npm test' } },
        { seq: 2, at: '2026-12-19T12:02:00Z', event: { type: 'command', status: 'finished', id: 'k1', command: 'npm test', exitCode: 0, output: '12 passing' } },
        { seq: 3, at: '2026-12-19T12:03:00Z', event: { type: 'command', status: 'refused', id: 'k2', command: 'rm -rf /', text: 'not allowed' } },
        { seq: 4, at: '2026-12-19T12:04:00Z', event: { type: 'file_read', path: 'src/a.ts' } },
        { seq: 5, at: '2026-12-19T12:05:00Z', event: { type: 'file_edit', path: 'src/b.ts' } },
        { seq: 6, at: '2026-12-19T12:06:00Z', event: { type: 'tool', status: 'used', tool: 'WebSearch', text: 'how to fix the build' } },
        { seq: 7, at: '2026-12-19T12:07:00Z', event: { type: 'mcp_call', status: 'used', server: 'github', tool: 'create_issue', arguments: '{}' } },
        { seq: 8, at: '2026-12-19T12:08:00Z', event: { type: 'error', code: 'CODING_AGENT_FAILED', text: 'boom' } },
        { seq: 9, at: '2026-12-19T12:11:00Z', event: { type: 'usage', inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        { seq: 10, at: '2026-12-19T12:11:00Z', event: { type: 'final', text: 'All green.', isError: false } },
    ],
}

const install = (overrides: Parameters<typeof installAgentDataBridge>[0] = {}) => installAgentDataBridge({
    agentDataSummary: jest.fn().mockResolvedValue(SUMMARY),
    importedConversations: jest.fn().mockResolvedValue({ items: [FIX_THE_BUILD, ADD_TESTS], total: 2 }),
    importedConversation: jest.fn().mockResolvedValue(DETAIL),
    ...overrides,
})

describe('ImportedConversationsSettings', () => {
    const showToast = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        mockUseToast.mockReturnValue({ showToast })
    })

    afterEach(() => removeMacBridge())

    test('an older Mac app is asked to update', async () => {
        installMacBridge()
        renderSettingsPage(<ImportedConversationsSettings />)

        expect(await screen.findByTestId('mac-update-notice')).toHaveTextContent('Update Unbiase Code to import from other coding agents.')
        expect(screen.queryByTestId('imported-list')).not.toBeInTheDocument()
    })

    test('lists the folders and the conversations', async () => {
        const bridge = install()
        renderSettingsPage(<ImportedConversationsSettings />)

        const folders = await screen.findByTestId('imported-folders')
        expect(screen.getByRole('heading', { level: 1, name: 'Imported conversations' })).toBeInTheDocument()
        expect(screen.getAllByText('4 conversations').length).toBeGreaterThan(0)

        expect(within(folders).getByTestId('imported-folder-all')).toHaveAttribute('aria-pressed', 'true')
        const website = within(folders).getByTestId('imported-folder-w1')
        expect(website).toHaveTextContent('website')
        expect(website).toHaveTextContent('/Users/nk/code/website')
        expect(within(website).getByText('site')).toBeInTheDocument()
        expect(website).toHaveTextContent('3 conversations')
        expect(within(folders).getByTestId('imported-folder-w0')).toHaveTextContent('Other folders')

        const fix = screen.getByTestId('imported-conversation-c1')
        expect(fix).toHaveTextContent('Fix the build')
        expect(fix).toHaveTextContent('Claude Code')
        expect(fix).toHaveTextContent('Dec 19, 2026 · 6 turns · claude-opus-4')
        const add = screen.getByTestId('imported-conversation-c2')
        expect(add).toHaveTextContent('Codex')
        expect(add).toHaveTextContent('Dec 18, 2026 · 2 turns')

        expect(bridge.importedConversations).toHaveBeenCalledWith({ folderId: undefined, query: undefined, offset: 0, limit: 50 })
    })

    test('picking a folder asks for its conversations', async () => {
        const bridge = install()
        renderSettingsPage(<ImportedConversationsSettings />)

        await userEvent.click(await screen.findByTestId('imported-folder-w1'))

        await waitFor(() => expect(bridge.importedConversations).toHaveBeenLastCalledWith({ folderId: 'w1', query: undefined, offset: 0, limit: 50 }))
        expect(screen.getByTestId('imported-folder-w1')).toHaveAttribute('aria-pressed', 'true')
        expect(screen.getByTestId('imported-folder-all')).toHaveAttribute('aria-pressed', 'false')
    })

    test('on a phone the folders are a select', async () => {
        const bridge = install()
        renderSettingsPage(<ImportedConversationsSettings />, { narrow: true })

        const select = await screen.findByTestId('imported-folder-select')
        expect(screen.queryByTestId('imported-folder-w1')).not.toBeInTheDocument()

        await userEvent.selectOptions(select, 'w0')

        await waitFor(() => expect(bridge.importedConversations).toHaveBeenLastCalledWith(expect.objectContaining({ folderId: 'w0' })))
    })

    test('Only runs by Unbiase Code asks for the app\'s own runs (UA-404)', async () => {
        const bridge = install()
        renderSettingsPage(<ImportedConversationsSettings />)
        await screen.findByTestId('imported-list')
        await userEvent.click(screen.getByTestId('imported-runs-only'))
        await waitFor(() => expect(bridge.importedConversations).toHaveBeenLastCalledWith(expect.objectContaining({ vendor: 'unbiase', offset: 0 })))
        await userEvent.click(screen.getByTestId('imported-runs-only'))
        await waitFor(() => expect(bridge.importedConversations).toHaveBeenLastCalledWith(expect.objectContaining({ vendor: undefined })))
    })

    test('search waits for typing to stop, then asks once with the words', async () => {
        const bridge = install()
        renderSettingsPage(<ImportedConversationsSettings />)

        await userEvent.type(await screen.findByTestId('imported-search'), 'build')

        await waitFor(() => expect(bridge.importedConversations).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'build' })))
        expect(bridge.importedConversations).toHaveBeenCalledTimes(2)
    })

    test('Show more brings the next page', async () => {
        const many = Array.from({ length: 60 }, (_, i) => ({ ...FIX_THE_BUILD, id: `c${i}`, title: `Conversation ${i}` }))
        const bridge = install({
            importedConversations: jest.fn()
                .mockResolvedValueOnce({ items: many.slice(0, 50), total: 60 })
                .mockResolvedValueOnce({ items: many.slice(50), total: 60 }),
        })
        renderSettingsPage(<ImportedConversationsSettings />)

        await userEvent.click(await screen.findByTestId('imported-show-more'))

        await waitFor(() => expect(bridge.importedConversations).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50 })))
        expect(await screen.findByTestId('imported-conversation-c59')).toBeInTheDocument()
        expect(screen.getAllByTestId(/^imported-conversation-/)).toHaveLength(60)
        expect(screen.queryByTestId('imported-show-more')).not.toBeInTheDocument()
    })

    test('opening a conversation shows its turns with what the agent did, and Back returns to the list', async () => {
        const bridge = install()
        renderSettingsPage(<ImportedConversationsSettings />)

        await userEvent.click(await screen.findByTestId('imported-open-c1'))

        const detail = await screen.findByTestId('imported-detail')
        expect(bridge.importedConversation).toHaveBeenCalledWith('c1', { from: 1, to: 200 })
        expect(screen.queryByTestId('imported-list')).not.toBeInTheDocument()
        expect(within(detail).getByRole('heading', { name: 'Fix the build' })).toBeInTheDocument()
        expect(within(detail).getByTestId('imported-detail-vendor')).toHaveTextContent('Claude Code')
        expect(detail).toHaveTextContent('2 turns')
        expect(detail).toHaveTextContent('10 events')
        expect(detail).toHaveTextContent('claude-opus-4')

        const user = within(detail).getByTestId('imported-turn-1')
        expect(user).toHaveTextContent('You')
        expect(user).toHaveTextContent('Please fix the build.')
        expect(within(detail).getByTestId('imported-turn-2')).toHaveTextContent('Done. The tests pass now.')

        expect(within(detail).queryByText(/npm install/)).not.toBeInTheDocument()
        const command = within(detail).getByTestId('imported-event-command')
        expect(command).toHaveTextContent('$ npm test')
        expect(command).toHaveTextContent('Exit 0')
        expect(within(command).queryByTestId('imported-event-output')).not.toBeInTheDocument()
        await userEvent.click(within(command).getByTestId('imported-event-output-toggle'))
        expect(within(command).getByTestId('imported-event-output')).toHaveTextContent('12 passing')

        expect(within(detail).getByTestId('imported-event-command-refused')).toHaveTextContent('Refused: rm -rf /')
        expect(within(detail).getByTestId('imported-event-file-read')).toHaveTextContent('Read src/a.ts')
        expect(within(detail).getByTestId('imported-event-file-edit')).toHaveTextContent('Edited src/b.ts')
        expect(within(detail).getByTestId('imported-event-tool')).toHaveTextContent('Used WebSearch: how to fix the build')
        expect(within(detail).getByTestId('imported-event-mcp')).toHaveTextContent('github › create_issue')
        expect(within(detail).getByTestId('imported-event-error')).toHaveTextContent('Error: boom')

        const trailing = within(detail).getByTestId('imported-trailing')
        expect(trailing).toHaveTextContent('What it did')
        expect(within(trailing).getByTestId('imported-event-usage')).toHaveTextContent('1,500 tokens')
        expect(within(trailing).getByTestId('imported-event-final')).toHaveTextContent('Final answer')
        expect(within(trailing).getByTestId('imported-event-final')).toHaveTextContent('All green.')
        expect(within(detail).queryByTestId('imported-load-more')).not.toBeInTheDocument()

        await userEvent.click(within(detail).getByTestId('imported-back'))

        expect(await screen.findByTestId('imported-list')).toBeInTheDocument()
        expect(screen.queryByTestId('imported-detail')).not.toBeInTheDocument()
    })

    test('a long conversation loads the next window of turns and events', async () => {
        const first = { ...DETAIL, turnCount: 3 }
        const second = {
            ...DETAIL,
            turnCount: 3,
            turns: [{ seq: 201, role: 'user' as const, text: 'Thanks!', at: '2026-12-19T12:20:00Z' }],
            events: [],
        }
        const bridge = install({ importedConversation: jest.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second) })
        renderSettingsPage(<ImportedConversationsSettings />)

        await userEvent.click(await screen.findByTestId('imported-open-c1'))
        await userEvent.click(await screen.findByTestId('imported-load-more'))

        expect(await screen.findByTestId('imported-turn-201')).toHaveTextContent('Thanks!')
        expect(bridge.importedConversation).toHaveBeenLastCalledWith('c1', { from: 201, to: 400 })
        expect(screen.queryByTestId('imported-load-more')).not.toBeInTheDocument()
    })

    test('says when nothing was imported yet, pointing to the Agent data page', async () => {
        install({
            agentDataSummary: jest.fn().mockResolvedValue({ ...SUMMARY, workspaces: [], totals: counts() }),
            importedConversations: jest.fn().mockResolvedValue({ items: [], total: 0 }),
        })
        renderSettingsPage(<ImportedConversationsSettings />)

        const empty = await screen.findByTestId('imported-empty')
        expect(empty).toHaveTextContent('No conversations imported yet. Import them on the Agent data page.')
        expect(within(empty).getByRole('link')).toHaveAttribute('href', '/settings/mac-app/agent-data')
        expect(screen.queryByTestId('imported-search')).not.toBeInTheDocument()
    })

    test('says when nothing matches a search', async () => {
        install({
            importedConversations: jest.fn()
                .mockResolvedValueOnce({ items: [FIX_THE_BUILD, ADD_TESTS], total: 2 })
                .mockResolvedValue({ items: [], total: 0 }),
        })
        renderSettingsPage(<ImportedConversationsSettings />)

        await userEvent.type(await screen.findByTestId('imported-search'), 'zzz')

        expect(await screen.findByTestId('imported-no-match')).toHaveTextContent('Nothing matches')
        expect(screen.queryByTestId('imported-empty')).not.toBeInTheDocument()
    })

    test('says when the list could not be read, and tries again', async () => {
        const bridge = install({
            importedConversations: jest.fn()
                .mockRejectedValueOnce(new Error('ipc closed'))
                .mockResolvedValue({ items: [FIX_THE_BUILD], total: 1 }),
        })
        renderSettingsPage(<ImportedConversationsSettings />)

        expect(await screen.findByTestId('imported-error')).toHaveTextContent("Couldn't read the imported conversations.")

        await userEvent.click(screen.getByTestId('imported-retry'))

        expect(await screen.findByTestId('imported-conversation-c1')).toBeInTheDocument()
        expect(bridge.importedConversations).toHaveBeenCalledTimes(2)
    })

    describe('live imports', () => {
        afterEach(() => jest.useRealTimers())

        test('when the agent data folder changes, the folders and the list are read again', async () => {
            jest.useFakeTimers()
            const bridge = install({
                agentDataVersion: jest.fn().mockResolvedValueOnce(3).mockResolvedValueOnce(3).mockResolvedValue(4),
            })
            renderSettingsPage(<ImportedConversationsSettings />)

            await screen.findByTestId('imported-conversation-c1')
            expect(bridge.importedConversations).toHaveBeenCalledTimes(1)
            expect(bridge.agentDataSummary).toHaveBeenCalledTimes(1)

            await act(async () => {
                jest.advanceTimersByTime(3000)
            })
            expect(bridge.agentDataVersion).toHaveBeenCalledTimes(2)
            expect(bridge.importedConversations).toHaveBeenCalledTimes(1)

            await act(async () => {
                jest.advanceTimersByTime(3000)
            })
            expect(bridge.agentDataVersion).toHaveBeenCalledTimes(3)
            await waitFor(() => expect(bridge.importedConversations).toHaveBeenCalledTimes(2))
            expect(bridge.agentDataSummary).toHaveBeenCalledTimes(2)
            expect(bridge.importedConversations).toHaveBeenLastCalledWith({ folderId: undefined, query: undefined, offset: 0, limit: 50 })

            await act(async () => {
                jest.advanceTimersByTime(3000)
            })
            expect(bridge.importedConversations).toHaveBeenCalledTimes(2)
        })

        test('an open conversation stays open while the list is read again', async () => {
            jest.useFakeTimers()
            const bridge = install({
                agentDataVersion: jest.fn().mockResolvedValueOnce(1).mockResolvedValue(2),
            })
            renderSettingsPage(<ImportedConversationsSettings />)
            await userEvent.click(await screen.findByTestId('imported-open-c1'))
            await screen.findByTestId('imported-detail')

            await act(async () => {
                jest.advanceTimersByTime(3000)
            })

            await waitFor(() => expect(bridge.importedConversations).toHaveBeenCalledTimes(2))
            expect(screen.getByTestId('imported-detail')).toBeInTheDocument()
            expect(screen.queryByTestId('imported-list')).not.toBeInTheDocument()
        })

        test('a Mac app without live imports is not asked', async () => {
            jest.useFakeTimers()
            const bridge = install({ agentDataVersion: undefined })
            renderSettingsPage(<ImportedConversationsSettings />)

            await screen.findByTestId('imported-conversation-c1')
            await act(async () => {
                jest.advanceTimersByTime(6500)
            })

            expect(bridge.importedConversations).toHaveBeenCalledTimes(1)
        })
    })

    describe('Continue in Build', () => {
        test('asks the Mac app to continue the open conversation in Build', async () => {
            const bridge = install()
            renderSettingsPage(<ImportedConversationsSettings />)
            await userEvent.click(await screen.findByTestId('imported-open-c1'))

            const button = await screen.findByTestId('imported-continue')
            expect(button).toHaveTextContent('Continue in Build')
            await userEvent.click(button)

            expect(bridge.continueInBuild).toHaveBeenCalledWith('c1')
            expect(showToast).not.toHaveBeenCalled()
            expect(screen.getByTestId('imported-detail')).toBeInTheDocument()
        })

        test('a Mac app without the handoff shows no button', async () => {
            install({ continueInBuild: undefined })
            renderSettingsPage(<ImportedConversationsSettings />)
            await userEvent.click(await screen.findByTestId('imported-open-c1'))

            expect(await screen.findByTestId('imported-detail')).toBeInTheDocument()
            expect(screen.queryByTestId('imported-continue')).not.toBeInTheDocument()
        })

        test('says so when the Mac app could not open it', async () => {
            install({ continueInBuild: jest.fn().mockRejectedValue(new Error('no window')) })
            jest.spyOn(console, 'error').mockImplementation(() => {})
            renderSettingsPage(<ImportedConversationsSettings />)
            await userEvent.click(await screen.findByTestId('imported-open-c1'))

            await userEvent.click(await screen.findByTestId('imported-continue'))

            await waitFor(() => expect(showToast).toHaveBeenCalledWith("The Mac app couldn't open this conversation in Build. Please try again."))
        })
    })
    test('with a query, a Mac app with the local search says whether it answered by meaning or by words', async () => {
        const importedConversations = jest.fn()
            .mockResolvedValueOnce({ items: [FIX_THE_BUILD, ADD_TESTS], total: 2 })
            .mockResolvedValueOnce({ items: [FIX_THE_BUILD], total: 1, mode: 'keyword' })
            .mockResolvedValueOnce({ items: [FIX_THE_BUILD], total: 1, mode: 'semantic' })
        install({ importedConversations })
        renderSettingsPage(<ImportedConversationsSettings />)
        await screen.findByTestId('imported-conversation-c1')
        expect(screen.queryByTestId('imported-search-mode')).not.toBeInTheDocument()

        await userEvent.type(screen.getByTestId('imported-search'), 'flaky')
        expect(await screen.findByTestId('imported-search-mode')).toHaveTextContent('By words')

        await userEvent.type(screen.getByTestId('imported-search'), ' tests')
        await waitFor(() => expect(screen.getByTestId('imported-search-mode')).toHaveTextContent('By meaning'))
    })
})

describe('buildTimeline', () => {
    test('puts each event under the turn before it, and the rest after the last turn', () => {
        const timeline = buildTimeline(DETAIL.turns, DETAIL.events)

        expect(timeline.turns.map(row => row.events.map(event => event.seq))).toEqual([[1, 2, 3, 4, 5, 6, 7, 8], []])
        expect(timeline.trailing.map(event => event.seq)).toEqual([9, 10])
    })

    test('without times every event follows the turns', () => {
        const turns = DETAIL.turns.map(turn => ({ ...turn, at: null }))

        const timeline = buildTimeline(turns, DETAIL.events)

        expect(timeline.turns.every(row => row.events.length === 0)).toBe(true)
        expect(timeline.trailing).toHaveLength(DETAIL.events.length)
    })
})
