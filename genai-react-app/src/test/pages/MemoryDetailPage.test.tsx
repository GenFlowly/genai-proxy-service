import React from 'react'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route } from 'react-router'
import MemoryDetailPage from '../../pages/MemoryPage/MemoryDetailPage'
import NewMemoryPage from '../../pages/MemoryPage/NewMemoryPage'
import MemoryEditPage from '../../pages/MemoryPage/MemoryEditPage'
import MemoryHistoryPage from '../../pages/MemoryPage/MemoryHistoryPage'
import MemoryUsedInPage from '../../pages/MemoryPage/MemoryUsedInPage'
import { queryClient } from '../../queryClient'
import { memoriesCache } from '../../services/memoriesService'
import { MemoryChange } from '../../models/memory.models'
import { FakeMemoryApi, memory, renderMemoryRoutes } from './MemoryPage/memoryTestKit'
import { swipeFromLeftEdge } from '../utils/edgeSwipe'
import { appliesLabel } from '../../pages/MemoryPage/memoryDetail'

const mockFetch = jest.fn()
jest.mock('../../utils/apiUtils', () => ({ fetchWithRetry: (...args: unknown[]) => mockFetch(...args) }))
jest.mock('../../components/navbar/Navbar', () => () => <div data-testid="navbar" />)

const mockShowToast = jest.fn()
const mockGetToken = jest.fn()
jest.mock('../../context/AuthContext', () => ({
    useAuth: () => ({ isAuthenticated: true, customerId: 'CU1', getAccessTokenSilently: mockGetToken }),
}))
jest.mock('../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }))

const mockBreakpoints = jest.fn()
jest.mock('../../hooks/useResponsiveBreakpoints', () => ({ useResponsiveBreakpoints: () => mockBreakpoints() }))

const desktop = { width: 1280, height: 900, isMobile: false, isNarrow: false }
const phone = { width: 390, height: 844, isMobile: true, isNarrow: true }

const CHANGES: MemoryChange[] = [
    {
        changeId: 'v1', type: 'LEARNED', createdAt: '2026-09-19T16:44:00Z', version: 1, text: 'Prefers short answers.',
        sourceType: 'CONVERSATION', conversationId: 'CONV1', messageId: 'MSG-1', conversationTitle: 'Learning From User Conversations',
        conversationAvailable: true, youSaid: 'Keep answers short.', reason: 'States a lasting preference.',
    },
    {
        changeId: 'v2', type: 'MOVED', createdAt: '2026-10-14T18:20:00Z', version: 2,
        from: [{ projectId: null, kind: 'EPISODIC' }], to: [{ projectId: null, kind: 'CORE' }],
    },
    {
        changeId: 'v3', type: 'EDITED_BY_YOU', createdAt: '2026-10-30T09:14:00Z', version: 3,
        text: 'Prefers concise answers.', previousText: 'Prefers short answers.',
    },
    {
        changeId: 'v4', type: 'UPDATED', createdAt: '2026-11-01T09:14:00Z', version: 4,
        text: 'Prefers concise answers with the conclusion first.', previousText: 'Prefers concise answers.',
        sourceType: 'CONVERSATION', conversationId: 'GONE', messageId: 'MSG-9', conversationAvailable: false,
        reason: 'Adds an ordering preference.',
    },
]

let api: FakeMemoryApi

function renderAt(path: string) {
    return renderMemoryRoutes(path, (
        <>
            <Route path="/memory" element={<div data-testid="list-page" />} />
            <Route path="/memory/new" element={<NewMemoryPage />} />
            <Route path="/memory/:memoryId" element={<MemoryDetailPage />} />
            <Route path="/memory/:memoryId/edit" element={<MemoryEditPage />} />
            <Route path="/memory/:memoryId/history" element={<MemoryHistoryPage />} />
            <Route path="/memory/:memoryId/usage" element={<MemoryUsedInPage />} />
        </>
    ))
}

beforeEach(() => {
    queryClient.clear()
    memoriesCache.clear()
    localStorage.clear()
    localStorage.setItem('customerId', 'CU1')
    mockGetToken.mockResolvedValue('tok')
    mockBreakpoints.mockReturnValue(desktop)
    api = new FakeMemoryApi()
    api.memories = [
        memory('MEM#m', 'Prefers concise answers with the conclusion first.', {
            version: 4, hitCount: 198, lastUsedAt: '2026-11-05T10:42:00Z', category: 'preference',
        }),
        memory('MEM#p', 'Report is due Dec 12.', { placements: [{ projectId: 'PRJa', kind: 'CORE' }, { projectId: 'PRJb', kind: 'EPISODIC' }] }),
    ]
    api.changes['MEM#m'] = CHANGES
    mockFetch.mockImplementation(api.handle)
})

/**
 * The bar's Commit opens the strip and the strip's Commit makes the version. Synchronous, as
 * user-event 13 is: an await before the caller's waitFor lets Commit's save update the page outside act.
 */
function commitThroughBar(message?: string) {
    userEvent.click(screen.getByTestId('memory-draft-commit'))
    if (message) userEvent.type(screen.getByTestId('memory-draft-commit-message'), message)
    userEvent.click(screen.getByTestId('memory-draft-commit-confirm'))
}

const USAGE = [
    {
        items: [
            { conversationId: 'CONV1', messageId: 'MSG-5', usedAt: '2026-11-05T10:42:00Z', how: 'core', conversationTitle: 'Weekly Report', conversationAvailable: true },
            { conversationId: 'CONV1', messageId: 'MSG-4', usedAt: '2026-11-05T10:41:00Z', how: 'core', conversationTitle: 'Weekly Report', conversationAvailable: true },
        ],
        nextCursor: '1',
        total: 198,
    },
    { items: [{ conversationId: 'GONE', messageId: 'MSG-2', usedAt: '2026-11-01T10:42:00Z', how: 'search', conversationAvailable: false }], total: 198 },
]

describe('MemoryDetailPage', () => {
    test('desktop: the text, where it applies, usage and history side by side', async () => {
        api.usage['MEM#m'] = USAGE
        renderAt('/memory/MEM%23m?scope=core')

        expect(await screen.findByTestId('memory-text-shown')).toHaveTextContent('Prefers concise answers with the conclusion first.')
        expect(document.title).toBe('Prefers concise answers with the conclusion fir… | Core memories | Memory | Unbiase AI')
        expect(screen.getByText('preference')).toBeInTheDocument()
        expect(within(screen.getByTestId('memory-applies')).getByText('Every conversation · Core')).toBeInTheDocument()
        const usage = screen.getByTestId('memory-usage')
        expect(within(usage).getByText('198')).toBeInTheDocument()
        expect(await within(usage).findByText('Weekly Report')).toBeInTheDocument()
        expect(within(usage).getByText(/^2 replies · last/)).toBeInTheDocument()
        expect(within(usage).getByRole('link', { name: 'See all usage' })).toHaveAttribute('href', '/memory/MEM%23m/usage?scope=core')

        const learned = await screen.findByTestId('timeline-v1')
        expect(within(learned).getByRole('link', { name: 'Learning From User Conversations' })).toHaveAttribute('href', '/chat/CONV1')
        expect(within(learned).getByText('“Keep answers short.”')).toBeInTheDocument()
        expect(within(learned).getByText('States a lasting preference.')).toBeInTheDocument()
        expect(within(learned).getByText('System')).toBeInTheDocument()
        expect(within(learned).getByRole('link', { name: 'View v1' })).toHaveAttribute('href', '/memory/MEM%23m?version=1&scope=core')
        const updated = screen.getByTestId('timeline-v4')
        expect(within(updated).getByText('v4 · published')).toBeInTheDocument()
        expect(within(updated).getByText('Deleted conversation')).toBeInTheDocument()
        expect(within(updated).getByText('with the conclusion first').tagName).toBe('INS')
        expect(within(updated).queryByRole('link', { name: /View v/ })).not.toBeInTheDocument()
        expect(within(screen.getByTestId('timeline-v2')).getByText('→')).toBeInTheDocument()
        expect(within(screen.getByTestId('timeline-v3')).getByTestId('version-history-restore-3')).toBeInTheDocument()
        expect(screen.queryByTestId('memory-detail-copy')).not.toBeInTheDocument()
    })

    test('desktop: Edit opens your draft in the card, and Commit makes the next version', async () => {
        renderAt('/memory/MEM%23m')
        await screen.findByTestId('memory-text-shown')

        await userEvent.click(screen.getByTestId('memory-edit'))
        const text = await screen.findByTestId('memory-text') as HTMLTextAreaElement
        expect(text).toHaveValue('Prefers concise answers with the conclusion first.')
        expect(text).toHaveFocus()
        expect(text.selectionStart).toBe(text.value.length)
        expect(screen.getByTestId('memory-draft-commit')).toBeDisabled()
        await userEvent.clear(text)
        await userEvent.type(text, 'Prefers bullet points.')
        expect(screen.getByTestId('memory-draft-version')).toHaveTextContent('Draft · changes since v4')
        commitThroughBar('Bullets')

        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Committed as v5'))
        expect(api.last('POST')!.body).toEqual({ rev: 1, message: 'Bullets' })
        expect(api.last('PUT')!.body.snapshot).toEqual({ text: 'Prefers bullet points.', placements: [{ projectId: null, kind: 'CORE' }] })
        expect(api.memories.find(m => m.memoryId === 'MEM#m')!.text).toBe('Prefers bullet points.')
        await waitFor(() => expect(screen.queryByTestId('memory-text')).not.toBeInTheDocument())
    })

    test("desktop: the editor's bar opens the memory's history", async () => {
        renderAt('/memory/MEM%23m?scope=core')
        await screen.findByTestId('memory-text-shown')

        await userEvent.click(screen.getByTestId('memory-edit'))
        await userEvent.click(await screen.findByTestId('memory-draft-history'))

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/memory\/MEM%23m\/history\?scope=core$/))
    })

    test('desktop: an older version is restored into your draft, then committed', async () => {
        renderAt('/memory/MEM%23m?version=1')

        expect(await screen.findByTestId('memory-older')).toHaveTextContent('This is version 1. Replies use the latest, version 4.')
        expect(screen.getByTestId('memory-text-shown')).toHaveTextContent('Prefers short answers.')
        await userEvent.click(screen.getByRole('button', { name: 'Restore as version 5' }))
        expect(await screen.findByTestId('memory-text')).toHaveValue('Prefers short answers.')
        expect(api.last('POST')!.path).toBe('/versioning/memories/MEM#m/restore')
        commitThroughBar()

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/memory\/MEM%23m\?scope=core$/))
        expect(api.memories.find(m => m.memoryId === 'MEM#m')!.text).toBe('Prefers short answers.')
    })

    test('a commit refused because a newer version landed says so and keeps the editor', async () => {
        renderAt('/memory/MEM%23m')
        await screen.findByTestId('memory-text-shown')
        api.refuseWith = 409

        await userEvent.click(screen.getByTestId('memory-edit'))
        await userEvent.type(await screen.findByTestId('memory-text'), ' Always.')
        commitThroughBar()

        expect(await screen.findByRole('alert')).toHaveTextContent('v9 was committed after your draft started from v1. Restore v9 or discard your draft to continue.')
        expect(screen.getByTestId('memory-text')).toBeInTheDocument()
    })

    test('a project memory offers Copy in the more menu and can leave just this project', async () => {
        renderAt('/memory/MEM%23p?scope=PRJb')
        await screen.findByTestId('memory-text-shown')

        await userEvent.click(screen.getByTestId('detail-more'))
        expect(screen.getByTestId('memory-detail-copy')).toBeInTheDocument()
        await userEvent.click(screen.getByTestId('memory-detail-delete'))
        await userEvent.click(screen.getByTestId('memory-remove-here'))

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/memory?scope=PRJb'))
        expect(api.last('DELETE')!.query.get('projectId')).toBe('PRJb')
    })

    test('moving it elsewhere follows it to its new list', async () => {
        renderAt('/memory/MEM%23m?scope=core')
        await screen.findByTestId('memory-text-shown')

        await userEvent.click(screen.getByTestId('memory-detail-move'))
        await userEvent.click(screen.getByTestId('memory-destination-PRJa'))
        await userEvent.click(screen.getByTestId('memory-move-confirm'))

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/memory/MEM%23m?scope=PRJa'))
    })

    test('a memory that no longer exists says so', async () => {
        renderAt('/memory/MEM%23gone')

        expect(await screen.findByText("This memory doesn't exist anymore.")).toBeInTheDocument()
    })

    test('phone: the text card, then rows for where it applies, usage and history', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/memory/MEM%23m?scope=core')
        await screen.findByTestId('memory-text-shown')

        expect(screen.getByTestId('detail-row-applies')).toHaveTextContent('Every conversation · Core')
        expect(screen.getByTestId('detail-row-usage')).toHaveTextContent('198 replies · last')
        expect(screen.getByTestId('detail-row-history')).toHaveTextContent('Version 4 · 4 changes')
        expect(screen.getByTestId('detail-row-history')).toHaveAttribute('href', '/memory/MEM%23m/history?scope=core')
        expect(screen.getByTestId('detail-row-usage')).toHaveAttribute('href', '/memory/MEM%23m/usage?scope=core')
        expect(screen.queryByTestId('detail-timeline')).not.toBeInTheDocument()

        await userEvent.click(screen.getByTestId('detail-row-applies'))
        expect(await screen.findByTestId('memory-destination-PRJa')).toBeInTheDocument()
    })

    test('phone: a swipe from the left edge goes back to the list it was opened from', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/memory/MEM%23m?scope=core')

        swipeFromLeftEdge(await screen.findByTestId('memory-text-shown'))

        expect(await screen.findByTestId('list-page')).toBeInTheDocument()
        expect(screen.getByTestId('location')).toHaveTextContent(/^\/memory\?scope=core$/)
    })

    test('phone: Edit and Restore open the edit page', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/memory/MEM%23m?scope=core&version=2')
        await screen.findByTestId('memory-text-shown')

        await userEvent.click(screen.getByRole('button', { name: 'Restore as version 5' }))

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/memory/MEM%23m/edit?version=2&scope=core'))
    })
})

describe('appliesLabel', () => {
    test('only Core in Profile applies to every conversation', () => {
        const names = { PRJ1: 'Market research' }
        expect(appliesLabel({ projectId: null, kind: 'CORE' }, names)).toBe('Every conversation · Core')
        expect(appliesLabel({ projectId: null, kind: 'EPISODIC' }, names)).toBe('When relevant · Episodic')
        expect(appliesLabel({ projectId: 'PRJ1', kind: 'EPISODIC' }, names)).toBe('Market research · Episodic')
    })
})

describe('MemoryEditPage', () => {
    test('shows the change while typing, and Commit makes the next version', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/memory/MEM%23m/edit?scope=core')
        const text = await screen.findByTestId('memory-text')
        expect(screen.queryByTestId('memory-change-preview')).not.toBeInTheDocument()
        expect(screen.getByTestId('detail-back')).toHaveAttribute('href', '/memory/MEM%23m?scope=core')

        await userEvent.type(text, ' Always.')
        expect(within(screen.getByTestId('memory-change-preview')).getByText('Always.').tagName).toBe('INS')
        expect(screen.getByText(`${'Prefers concise answers with the conclusion first. Always.'.length} / 500`)).toBeInTheDocument()
        commitThroughBar()

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/memory\/MEM%23m\?scope=core$/))
        expect(api.memories.find(m => m.memoryId === 'MEM#m')).toMatchObject({ text: 'Prefers concise answers with the conclusion first. Always.', version: 5 })
    })

    test("phone: History in the bar opens the memory's history", async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/memory/MEM%23m/edit?scope=core')
        await screen.findByTestId('memory-text')

        await userEvent.click(screen.getByTestId('memory-draft-history'))
        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/memory\/MEM%23m\/history\?scope=core$/))
    })

    test('restoring an older version asks before it replaces your draft', async () => {
        mockBreakpoints.mockReturnValue(phone)
        api.drafts['MEM#m'] = {
            baseVersion: 4, rev: 3, updatedAt: 'now',
            snapshot: { text: 'My draft.', placements: [{ projectId: null, kind: 'CORE' }] },
        }
        renderAt('/memory/MEM%23m/edit?version=1')

        expect(await screen.findByTestId('memory-text')).toHaveValue('My draft.')
        expect(screen.getByTestId('memory-draft-replace')).toHaveTextContent('You have a draft. Replace it with v1?')
        await userEvent.click(screen.getByRole('button', { name: 'Replace' }))

        await waitFor(() => expect(screen.getByTestId('memory-text')).toHaveValue('Prefers short answers.'))
        expect(api.last('POST')!.body).toEqual({ version: 1, rev: 3 })
    })

    test('Close editor keeps your draft, and a draft from before the latest version says so', async () => {
        api.drafts['MEM#m'] = {
            baseVersion: 2, rev: 1, updatedAt: 'now',
            snapshot: { text: 'Old draft.', placements: [{ projectId: null, kind: 'CORE' }] },
        }
        renderAt('/memory/MEM%23m/edit')

        expect(await screen.findByRole('alert')).toHaveTextContent('v4 was committed after your draft started from v2.')
        expect(screen.getByTestId('memory-draft-version')).toHaveTextContent('Draft · changes since v2')
        expect(screen.getByTestId('memory-draft-commit')).toBeDisabled()
        await userEvent.click(screen.getByTestId('memory-draft-more'))
        await userEvent.click(screen.getByTestId('memory-draft-close'))

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/memory\/MEM%23m\?scope=core$/))
        expect(api.drafts['MEM#m'].snapshot.text).toBe('Old draft.')
    })
})

describe('MemoryHistoryPage', () => {
    test('every change as a version, with a link back to the memory', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/memory/MEM%23m/history')

        const timeline = await screen.findByTestId('detail-timeline')
        expect(within(timeline).getAllByRole('listitem')).toHaveLength(4)
        expect(within(screen.getByTestId('timeline-v1')).getByText('Learned from a conversation')).toBeInTheDocument()
        expect(screen.getByTestId('detail-back')).toHaveTextContent('Memory')
    })
})

describe('MemoryUsedInPage', () => {
    test('one row per conversation, with older uses on request', async () => {
        mockBreakpoints.mockReturnValue(phone)
        api.usage['MEM#m'] = USAGE
        renderAt('/memory/MEM%23m/usage')

        const list = await screen.findByTestId('detail-conversations')
        expect(within(list).getByRole('link', { name: /Weekly Report/ })).toHaveAttribute('href', '/chat/CONV1')
        expect(within(list).getByText(/^2 replies · last/)).toBeInTheDocument()
        await userEvent.click(screen.getByTestId('memory-usage-load-more'))
        expect(await within(list).findByText('Deleted conversation')).toBeInTheDocument()
        expect(screen.queryByTestId('memory-usage-load-more')).not.toBeInTheDocument()
        expect(screen.getByTestId('memory-usage-unlisted')).toHaveTextContent('Plus 195 earlier replies, from before conversations were listed.')
    })

    test('replies from before conversations were listed are counted, not hidden', async () => {
        mockBreakpoints.mockReturnValue(phone)
        api.memories = [memory('MEM#old', 'Runs a studio.', { hitCount: 12 })]
        renderAt('/memory/MEM%23old/usage')

        expect(await screen.findByTestId('memory-usage-empty')).toHaveTextContent('12 replies used it before conversations were listed.')
        expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('12 replies')
    })

    test('desktop: a count without a last use says the date was not recorded', async () => {
        api.memories = [memory('MEM#old', 'Runs a studio.', { hitCount: 12 })]
        renderAt('/memory/MEM%23old')

        const usage = await screen.findByTestId('memory-usage')
        expect(within(usage).getByText('12')).toBeInTheDocument()
        expect(within(usage).getByText('last use not recorded')).toBeInTheDocument()
    })

    test('says when it was never used', async () => {
        renderAt('/memory/MEM%23p/usage')

        expect(await screen.findByText('Not used in any reply yet.')).toBeInTheDocument()
    })
})

describe('NewMemoryPage', () => {
    test('adds a memory to the chosen project and opens it', async () => {
        renderAt('/memory/new?scope=PRJa')
        const where = await screen.findByTestId('new-memory-where')
        await waitFor(() => expect(where).toHaveValue('PRJa'))
        expect(screen.getByText('Core: included in every conversation in this project.')).toBeInTheDocument()
        expect(screen.getByTestId('new-memory-save')).toBeDisabled()

        await userEvent.click(screen.getByTestId('memory-kind-episodic'))
        await userEvent.type(screen.getByTestId('new-memory-text'), '  Survey has 420 responses.  ')
        await userEvent.click(screen.getByTestId('new-memory-save'))

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/memory/MEM%23new?scope=PRJa'))
        expect(api.last('POST')!.body).toEqual({ text: 'Survey has 420 responses.', kind: 'EPISODIC', projectId: 'PRJa' })
    })

    test('phone: a swipe from the left edge goes back to the list it was opened from', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/memory/new?scope=episodic')

        swipeFromLeftEdge(await screen.findByTestId('new-memory-text'))

        expect(await screen.findByTestId('list-page')).toBeInTheDocument()
        expect(screen.getByTestId('location')).toHaveTextContent(/^\/memory\?scope=episodic$/)
    })

    test('starts in Profile from a Profile list', async () => {
        renderAt('/memory/new?scope=episodic')

        expect(await screen.findByTestId('new-memory-where')).toHaveValue('profile')
        expect(screen.getByTestId('memory-kind-episodic')).toHaveAttribute('aria-pressed', 'true')
    })

    test('a failed add keeps the text', async () => {
        renderAt('/memory/new')
        mockFetch.mockImplementation(async (url: string, init?: RequestInit) =>
            init?.method === 'POST' ? { ok: false, status: 500, statusText: 'Error', json: async () => ({}) } : api.handle(url, init))
        await userEvent.type(await screen.findByTestId('new-memory-text'), 'Prefers metric units.')

        await userEvent.click(screen.getByTestId('new-memory-save'))

        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("Couldn't add the memory."))
        expect(screen.getByTestId('new-memory-text')).toHaveValue('Prefers metric units.')
    })
})
