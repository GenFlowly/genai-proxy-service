import React from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import '@testing-library/jest-dom'
import InstructionDetailPage from '../../../pages/InstructionDetailPage/InstructionDetailPage'
import InstructionEditPage from '../../../pages/InstructionDetailPage/InstructionEditPage'
import InstructionHistoryPage from '../../../pages/InstructionDetailPage/InstructionHistoryPage'
import InstructionUsedInPage from '../../../pages/InstructionDetailPage/InstructionUsedInPage'
import { queryClient } from '../../../queryClient'
import { EdgeSwipeProvider } from '../../../context/EdgeSwipeContext'
import { LayoutProvider } from '../../../context/LayoutContext'
import { swipeFromLeftEdge } from '../../utils/edgeSwipe'
import { useAuth } from '../../../context/AuthContext'
import * as instructionService from '../../../services/instructionService'
import * as moderationService from '../../../services/moderationService'
import * as versioningService from '../../../services/versioningService'
import { InstructionResponse, InstructionUsageResponse } from '../../../models/instruction.models'

jest.mock('../../../components/navbar/Navbar', () => () => <div data-testid="navbar" />)
jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }))

const mockShowToast = jest.fn()
jest.mock('../../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }))

const mockBreakpoints = jest.fn()
jest.mock('../../../hooks/useResponsiveBreakpoints', () => ({ useResponsiveBreakpoints: () => mockBreakpoints() }))

// The library's markdown renderer and code editor don't run in JSDOM.
jest.mock('@genflowly/component-library', () => ({
    ...jest.requireActual('@genflowly/component-library'),
    ReaderFriendlyTextContainer: ({ content }: { content: string }) => <div data-testid="markdown">{content}</div>,
    TextEditor: ({ value, onChange, 'data-testid': testId }: { value: string; onChange: (v: string) => void; 'data-testid'?: string }) => (
        <textarea data-testid={testId ?? 'text-editor'} value={value} onChange={event => onChange(event.target.value)} />
    ),
}))

jest.mock('../../../components/common/ShareModal/ShareModal', () => function MockShareModal(props: any) {
    if (!props.isOpen) return null
    return (
        <div data-testid="share-modal">
            <button onClick={() => props.onSave('SPECIFIC', [{ customerId: 'c1', role: 'EDIT' }], [{ customerId: 'c2' }])}>Save sharing</button>
        </div>
    )
})

const desktop = { width: 1280, height: 900, isMobile: false, isNarrow: false }
const phone = { width: 390, height: 844, isMobile: true, isNarrow: true }

const V1: InstructionResponse = {
    id: 'INS-1', version: 1, name: 'Early-Stage VC', role: 'OWNER', createdAt: '2026-09-03T09:41:00Z',
    instruction: 'You are a VC. You look at customer anecdotes.',
}
const V2: InstructionResponse = {
    ...V1, version: 2, name: 'Early-Stage AI VC', createdAt: '2026-10-28T14:10:00Z', icon: '📊', color: '#6d3be5',
    category: 'Analysis', tags: ['startups', 'AI'],
    instruction: 'You are a VC. Your expertise lies in what will fail. You look at customer anecdotes.',
}
const USAGE: InstructionUsageResponse = {
    usageCount: 7,
    lastUsedAt: '2026-11-06T13:12:00Z',
    conversations: [
        { conversationId: 'CONV1', title: 'Startup Pitch Review', firstUsedAt: '2026-11-06T13:12:00Z' },
        { conversationId: 'CONV2', title: 'Deal Memo' },
    ],
    omitted: 0,
}

const mockRefresh = jest.fn()
const mockLogin = jest.fn()

function auth(overrides: Record<string, unknown> = {}) {
    ;(useAuth as jest.Mock).mockReturnValue({
        customerInstructions: [V1, V2],
        refreshInstructions: mockRefresh,
        isInstructionsLoaded: true,
        isAuthenticated: true,
        loginWithRedirect: mockLogin,
        entitlements: { canShare: true },
        getAccessTokenSilently: jest.fn().mockResolvedValue('tok'),
        ...overrides,
    })
}

function LocationProbe() {
    const location = useLocation()
    return <div data-testid="location">{location.pathname + location.search}</div>
}

function renderAt(path: string) {
    return render(
        <QueryClientProvider client={queryClient}>
            <LayoutProvider>
            <MemoryRouter initialEntries={[path]}>
                <EdgeSwipeProvider>
                <Routes>
                    <Route path="/instructions" element={<div data-testid="list-page" />} />
                    <Route path="/instructions/new" element={<InstructionEditPage isNew />} />
                    <Route path="/instructions/:instructionId" element={<InstructionDetailPage />} />
                    <Route path="/instructions/:instructionId/edit" element={<InstructionEditPage />} />
                    <Route path="/instructions/:instructionId/history" element={<InstructionHistoryPage />} />
                    <Route path="/instructions/:instructionId/usage" element={<InstructionUsedInPage />} />
                </Routes>
                <LocationProbe />
                </EdgeSwipeProvider>
            </MemoryRouter>
            </LayoutProvider>
        </QueryClientProvider>,
    )
}

/** Waits for the desktop detail page's versions and usage to load. */
async function detailLoaded() {
    await screen.findByTestId('timeline-v2')
    await within(screen.getByTestId('instruction-usage')).findByText('7')
}

beforeEach(() => {
    jest.clearAllMocks()
    queryClient.clear()
    mockBreakpoints.mockReturnValue(desktop)
    auth()
    jest.spyOn(instructionService, 'getInstructionUsage').mockResolvedValue(USAGE)
    jest.spyOn(instructionService, 'getInstructionSharedUsers').mockResolvedValue([
        { customerId: 'c1', name: 'Priya Natarajan', username: 'priya', role: 'EDIT' },
    ])
    jest.spyOn(instructionService, 'createInstruction').mockResolvedValue({ ...V2, version: 3 })
    jest.spyOn(instructionService, 'deleteInstruction').mockResolvedValue(undefined)
    jest.spyOn(instructionService, 'shareInstruction').mockResolvedValue(undefined)
    jest.spyOn(instructionService, 'unshareInstruction').mockResolvedValue(undefined)
    jest.spyOn(window, 'confirm').mockReturnValue(true)
    jest.spyOn(versioningService, 'getDraft').mockResolvedValue({ publishedVersion: 2, draft: null })
    jest.spyOn(versioningService, 'saveDraft').mockImplementation(async (_t, _k, _id, req: any) => ({
        publishedVersion: 2, draft: { baseVersion: req.baseVersion, rev: (req.rev ?? 0) + 1, updatedAt: 'now' },
    }))
    jest.spyOn(versioningService, 'commitDraft').mockResolvedValue({ version: 3 })
    jest.spyOn(versioningService, 'discardDraft').mockResolvedValue({ publishedVersion: 2, draft: null })
    jest.spyOn(versioningService, 'restoreVersion').mockImplementation(async (_t, _k, _id, req: any) => ({
        publishedVersion: 2,
        draft: { baseVersion: 2, rev: (req.rev ?? 0) + 1, updatedAt: 'now', restoredFrom: req.version },
        snapshot: { name: V1.name, instruction: V1.instruction },
    }) as any)
    jest.spyOn(versioningService, 'getVersionHistory').mockResolvedValue({
        type: 'instructions', entityId: 'INS-1', publishedVersion: 2, nextBefore: null, draft: null,
        versions: [
            { version: 2, createdAt: V2.createdAt!, authorId: 'CU1', authorName: 'nkrt', reason: 'COMMITTED', message: 'Sharper' },
            { version: 1, createdAt: V1.createdAt!, authorId: 'CU1', authorName: 'nkrt', reason: 'BASELINE' },
        ],
    })
})

const DRAFT = { publishedVersion: 2, draft: { baseVersion: 2, rev: 4, updatedAt: 'now' }, snapshot: { name: V2.name, instruction: 'My draft text.' } }

describe('InstructionDetailPage', () => {
    test('desktop: the instruction, who it is shared with, your usage and its versions', async () => {
        renderAt('/instructions/INS-1')

        const card = screen.getByTestId('instruction-card')
        expect(within(card).getByRole('heading', { name: 'Early-Stage AI VC' })).toBeInTheDocument()
        expect(document.title).toBe('Early-Stage AI VC | Instructions | Unbiase AI')
        expect(within(card).getByText('Analysis')).toBeInTheDocument()
        expect(within(card).getByText('#startups')).toBeInTheDocument()
        expect(within(card).getByTestId('markdown')).toHaveTextContent('Your expertise lies in what will fail.')
        expect(within(card).getByText('Version 2')).toBeInTheDocument()

        const sharing = screen.getByTestId('instruction-sharing')
        expect(within(sharing).getByText('You own it')).toBeInTheDocument()
        expect(await within(sharing).findByText('Priya Natarajan')).toBeInTheDocument()
        expect(within(sharing).getByText('1 person can use it')).toBeInTheDocument()
        expect(within(sharing).getByText('Can edit')).toBeInTheDocument()

        const usage = screen.getByTestId('instruction-usage')
        expect(await within(usage).findByText('7')).toBeInTheDocument()
        expect(within(usage).getByRole('link', { name: /Startup Pitch Review/ })).toHaveAttribute('href', '/chat/CONV1')
        expect(within(usage).getByRole('link', { name: 'See all usage' })).toHaveAttribute('href', '/instructions/INS-1/usage')

        const latest = await screen.findByTestId('timeline-v2')
        expect(latest).toHaveTextContent('Committed')
        expect(latest).toHaveTextContent('Sharper')
        expect(within(latest).queryByRole('link', { name: /View v/ })).not.toBeInTheDocument()
        const first = screen.getByTestId('timeline-v1')
        expect(first).toHaveTextContent('Before history was kept')
        expect(within(first).getByRole('link', { name: 'View v1' })).toHaveAttribute('href', '/instructions/INS-1?version=1')
    })

    test('desktop: Edit opens your draft in place; Commit makes it the next version', async () => {
        renderAt('/instructions/INS-1')

        await userEvent.click(screen.getByTestId('instruction-edit'))
        const text = await screen.findByTestId('instruction-draft-text')
        expect(text).toHaveValue(V2.instruction)
        expect(screen.getByTestId('instruction-draft-status')).toHaveTextContent('v2')
        expect(screen.getByTestId('instruction-draft-commit')).toBeDisabled()
        await userEvent.type(text, ' Be brief.')
        expect(screen.getByTestId('instruction-draft-status')).toHaveTextContent('Draft · changes since v2')
        await userEvent.type(screen.getByTestId('instruction-draft-message'), 'Shorter')
        // Not awaited: user-event 13 clicks synchronously, and an await here lets Commit's save update the page outside act.
        userEvent.click(screen.getByTestId('instruction-draft-commit'))

        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Committed as v3'))
        expect(versioningService.saveDraft).toHaveBeenLastCalledWith('tok', 'instructions', 'INS-1', {
            baseVersion: 2, rev: null, snapshot: { name: 'Early-Stage AI VC', instruction: `${V2.instruction} Be brief.` },
        })
        expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-1', { rev: 1, message: 'Shorter' })
        expect(instructionService.createInstruction).not.toHaveBeenCalled()
        expect(mockRefresh).toHaveBeenCalled()
        await waitFor(() => expect(screen.queryByTestId('instruction-draft-text')).not.toBeInTheDocument())
        expect(versioningService.getVersionHistory).toHaveBeenCalledTimes(2)
    })

    test('an edit saves your draft a moment later', async () => {
        renderAt('/instructions/INS-1')
        await userEvent.click(screen.getByTestId('instruction-edit'))

        await userEvent.type(await screen.findByTestId('instruction-draft-text'), '!')

        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledTimes(1), { timeout: 3000 })
        await waitFor(() => expect(screen.getByTestId('instruction-draft-status')).toHaveTextContent('Draft saved'))
    })

    test('a refused commit says why and keeps the editor', async () => {
        ;(versioningService.commitDraft as jest.Mock).mockRejectedValueOnce(
            new versioningService.VersioningError('v3 was committed after your draft started from v2. Restore v3 or discard your draft to continue.', 409),
        )
        renderAt('/instructions/INS-1')

        await userEvent.click(screen.getByTestId('instruction-edit'))
        await userEvent.type(await screen.findByTestId('instruction-draft-text'), ' Be brief.')
        userEvent.click(screen.getByTestId('instruction-draft-commit'))

        expect(await screen.findByRole('alert')).toHaveTextContent('v3 was committed after your draft started from v2.')
        expect(screen.getByTestId('instruction-draft-text')).toBeInTheDocument()
    })

    test('an older version shows a banner, and Restore puts it into your draft to commit', async () => {
        renderAt('/instructions/INS-1?version=1')

        expect(screen.getByTestId('instruction-older')).toHaveTextContent('This is version 1. Chats use the latest, version 2.')
        expect(screen.getByTestId('markdown')).toHaveTextContent(V1.instruction)
        await userEvent.click(screen.getByRole('button', { name: 'Restore as version 3' }))
        expect(await screen.findByTestId('instruction-draft-text')).toHaveValue(V1.instruction)
        expect(versioningService.restoreVersion).toHaveBeenCalledWith('tok', 'instructions', 'INS-1', { version: 1, rev: null })
        userEvent.click(screen.getByTestId('instruction-draft-commit'))

        await waitFor(() => expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-1', { rev: 1 }))
        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/instructions\/INS-1$/))
    })

    test('Delete is in the more menu, asks first and returns to the list', async () => {
        renderAt('/instructions/INS-1')

        await userEvent.click(screen.getByTestId('detail-more'))
        await userEvent.click(screen.getByTestId('instruction-delete'))

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/instructions'))
        expect(window.confirm).toHaveBeenCalled()
        expect(instructionService.deleteInstruction).toHaveBeenCalledWith('tok', 'INS-1')
    })

    test('a failed delete says so', async () => {
        ;(instructionService.deleteInstruction as jest.Mock).mockRejectedValueOnce(new Error('403'))
        renderAt('/instructions/INS-1')

        await userEvent.click(screen.getByTestId('detail-more'))
        await userEvent.click(screen.getByTestId('instruction-delete'))

        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Failed to delete instruction. You can only delete instructions you own.'))
    })

    test('Share saves who can use it', async () => {
        renderAt('/instructions/INS-1')

        await userEvent.click(screen.getByTestId('instruction-share'))
        await userEvent.click(screen.getByText('Save sharing'))

        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Instruction share settings updated successfully!'))
        expect(instructionService.shareInstruction).toHaveBeenCalledWith('tok', 'INS-1', 'c1', 'EDIT')
        expect(instructionService.unshareInstruction).toHaveBeenCalledWith('tok', 'INS-1', 'c2')
    })

    test('a failed share says so', async () => {
        ;(instructionService.shareInstruction as jest.Mock).mockRejectedValueOnce(new Error('403'))
        renderAt('/instructions/INS-1')

        await userEvent.click(screen.getByTestId('instruction-share'))
        await userEvent.click(screen.getByText('Save sharing'))

        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Failed to share instruction. Make sure you own it.'))
    })

    test('view-only access shows no Edit, Share or Delete', async () => {
        auth({ customerInstructions: [{ ...V1, role: 'VIEW' }, { ...V2, role: 'VIEW' }] })
        renderAt('/instructions/INS-1')
        await detailLoaded()

        expect(within(screen.getByTestId('instruction-sharing')).getByText('Shared with you · view only')).toBeInTheDocument()
        expect(screen.queryByTestId('instruction-edit')).not.toBeInTheDocument()
        expect(screen.queryByTestId('instruction-share')).not.toBeInTheDocument()
        expect(screen.queryByTestId('detail-more')).not.toBeInTheDocument()
        expect(instructionService.getInstructionSharedUsers).not.toHaveBeenCalled()
    })

    describe('shared with you', () => {
        const owner = { ownerCustomerId: 'CU-M', ownerUsername: 'mara', canBlock: true, canRemove: true, alreadyReported: false }

        beforeEach(() => {
            jest.spyOn(moderationService, 'getSharedItemOwner').mockResolvedValue(owner)
            auth({ customerInstructions: [{ ...V1, role: 'VIEW' }, { ...V2, role: 'VIEW' }] })
        })

        test('desktop: Report and Block are in the more menu and name the owner', async () => {
            renderAt('/instructions/INS-1')
            const more = await screen.findByTestId('detail-more')
            await userEvent.click(more)
            expect(screen.getByTestId('instruction-report')).toHaveTextContent('Report instruction')
            expect(screen.getByTestId('instruction-block')).toHaveTextContent('Block @mara')
        })

        test('Report opens the report dialog', async () => {
            renderAt('/instructions/INS-1')
            await userEvent.click(await screen.findByTestId('detail-more'))
            await userEvent.click(screen.getByTestId('instruction-report'))
            expect(await screen.findByTestId('report-form')).toBeInTheDocument()
        })

        test('the owner sees neither', async () => {
            auth()
            renderAt('/instructions/INS-1')
            await screen.findByTestId('instruction-card')
            expect(moderationService.getSharedItemOwner).not.toHaveBeenCalled()
            expect(screen.queryByTestId('instruction-report')).not.toBeInTheDocument()
        })
    })

    test.each([
        ['CONTENT_BLOCKED', "Can't share this. It contains language that breaks our content rules, so it stays private."],
        ['BLOCKED', "You can't share with this user."],
    ])('a share refused with %s says why', async (code, message) => {
        ;(instructionService.shareInstruction as jest.Mock).mockRejectedValueOnce(new moderationService.ModerationError('no', code as 'BLOCKED'))
        jest.spyOn(console, 'error').mockImplementation(() => undefined)
        renderAt('/instructions/INS-1')
        await userEvent.click((await screen.findAllByTestId('instruction-share'))[0])
        await userEvent.click(screen.getByText('Save sharing'))
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(message))
    })

    test('committing a listed word into a shared instruction says why', async () => {
        ;(versioningService.commitDraft as jest.Mock).mockRejectedValueOnce(
            new versioningService.VersioningError("Can't save this. It's shared with other people and contains language that breaks our content rules.", 422, 'CONTENT_BLOCKED'),
        )
        renderAt('/instructions/INS-1')
        await userEvent.click(await screen.findByTestId('instruction-edit'))
        await userEvent.type(await screen.findByTestId('instruction-draft-text'), ' badword')
        userEvent.click(screen.getByTestId('instruction-draft-commit'))
        expect(await screen.findByRole('alert')).toHaveTextContent('breaks our content rules')
    })

    test('an instruction you cannot see says so, and a signed-out visitor is sent to sign in', () => {
        auth({ customerInstructions: [], isAuthenticated: false })
        renderAt('/instructions/INS-1')

        expect(screen.getByTestId('instruction-not-found')).toBeInTheDocument()
        expect(mockLogin).toHaveBeenCalled()
    })

    test('phone: rows for sharing, usage and versions; Edit opens its own page', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/instructions/INS-1')

        expect(await screen.findByText('You and 1 other')).toBeInTheDocument()
        expect(await screen.findByText(/^7 chats · last/)).toBeInTheDocument()
        expect(screen.getByTestId('detail-row-versions')).toHaveTextContent('Version 2 ·')
        expect(screen.getByTestId('detail-row-versions')).toHaveAttribute('href', '/instructions/INS-1/history')
        expect(screen.getByTestId('detail-row-usage')).toHaveAttribute('href', '/instructions/INS-1/usage')
        await userEvent.click(screen.getByTestId('detail-row-sharing'))
        expect(screen.getByTestId('share-modal')).toBeInTheDocument()

        await userEvent.click(screen.getByTestId('instruction-edit'))
        expect(screen.getByTestId('location')).toHaveTextContent('/instructions/INS-1/edit')
        expect(await screen.findByTestId('instruction-draft-text')).toHaveValue(V2.instruction)
    })

    test('phone: a swipe from the left edge goes back to the instructions', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/instructions/INS-1')

        swipeFromLeftEdge(await screen.findByTestId('instruction-text'))

        expect(await screen.findByTestId('list-page')).toBeInTheDocument()
        expect(screen.getByTestId('location')).toHaveTextContent(/^\/instructions$/)
    })

    test('phone: a swipe on a version\'s history goes back one step, to the instruction', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/instructions/INS-1/history')

        swipeFromLeftEdge(await screen.findByTestId('detail-back'))

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/instructions\/INS-1$/))
    })

    test('phone: a long instruction is clipped until you ask for all of it', async () => {
        mockBreakpoints.mockReturnValue(phone)
        auth({ customerInstructions: [{ ...V2, instruction: 'Long. '.repeat(200) }] })
        renderAt('/instructions/INS-1')
        await screen.findByText('You and 1 other')
        await screen.findByText(/^7 chats · last/)

        const toggle = screen.getByRole('button', { name: 'Show the full instruction' })
        expect(screen.getByTestId('instruction-text').className).toMatch(/clipped/)
        await userEvent.click(toggle)
        expect(screen.getByTestId('instruction-text').className).not.toMatch(/clipped/)
        expect(screen.getByRole('button', { name: 'Show less' })).toBeInTheDocument()
    })
})

describe('InstructionEditPage', () => {
    test('a new instruction is created and opened', async () => {
        jest.spyOn(instructionService, 'createInstruction').mockResolvedValueOnce({ ...V1, id: 'INS-new' })
        renderAt('/instructions/new')

        expect(screen.getByTestId('instruction-save')).toBeDisabled()
        await userEvent.type(screen.getByPlaceholderText('e.g., Code Reviewer Persona'), 'Reviewer')
        await userEvent.type(screen.getByTestId('instruction-edit-text'), 'Check every diff.')
        await userEvent.click(screen.getByTestId('instruction-save'))

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/instructions/INS-new'))
        expect(instructionService.createInstruction).toHaveBeenCalledWith('tok', {
            instruction: 'Check every diff.', instructionName: 'Reviewer', existingInstructionId: undefined,
        })
    })

    test('your saved draft opens; Discard drops it after asking', async () => {
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue(DRAFT)
        renderAt('/instructions/INS-1/edit')

        expect(await screen.findByTestId('instruction-draft-text')).toHaveValue('My draft text.')
        expect(screen.getByTestId('instruction-draft-status')).toHaveTextContent('Draft · changes since v2')
        await userEvent.click(screen.getByTestId('instruction-draft-discard'))
        await userEvent.click(screen.getByTestId('instruction-draft-discard-confirm'))

        await waitFor(() => expect(screen.getByTestId('instruction-draft-text')).toHaveValue(V2.instruction))
        expect(versioningService.discardDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-1', 4)
    })

    test('a draft from before the latest version says so', async () => {
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue({ ...DRAFT, draft: { ...DRAFT.draft, baseVersion: 1 } })
        renderAt('/instructions/INS-1/edit')

        expect(await screen.findByRole('alert')).toHaveTextContent('v2 was committed after your draft started from v1. Restore v2 or discard your draft to continue.')
        expect(screen.getByTestId('instruction-draft-status')).toHaveTextContent('Draft · changes since v1')
    })

    test('restoring an older version asks before it replaces your draft', async () => {
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue(DRAFT)
        renderAt('/instructions/INS-1/edit?version=1')

        expect(await screen.findByTestId('instruction-draft-replace')).toHaveTextContent('You have a draft. Replace it with v1?')
        expect(screen.getByTestId('instruction-draft-text')).toHaveValue('My draft text.')
        await userEvent.click(screen.getByRole('button', { name: 'Replace' }))

        await waitFor(() => expect(screen.getByTestId('instruction-draft-text')).toHaveValue(V1.instruction))
        expect(versioningService.restoreVersion).toHaveBeenCalledWith('tok', 'instructions', 'INS-1', { version: 1, rev: 4 })
    })

    test('a phone commit goes back to the instruction; Back keeps the draft', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/instructions/INS-1/edit')

        await userEvent.type(await screen.findByTestId('instruction-draft-text'), ' Be brief.')
        await userEvent.click(screen.getByRole('button', { name: 'Back' }))
        expect(screen.getByTestId('location')).toHaveTextContent(/^\/instructions\/INS-1$/)
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledTimes(1))
    })

    test('view-only access goes back to the instruction', async () => {
        auth({ customerInstructions: [{ ...V2, role: 'VIEW' }] })
        renderAt('/instructions/INS-1/edit')

        expect(screen.getByTestId('location')).toHaveTextContent(/^\/instructions\/INS-1$/)
        await detailLoaded()
    })

    test('a signed-out visitor creating one is sent to sign in', () => {
        auth({ customerInstructions: [], isAuthenticated: false })
        renderAt('/instructions/new')

        expect(mockLogin).toHaveBeenCalled()
    })
})

describe('InstructionHistoryPage', () => {
    test('every version, newest first, each older one with a link to view it, and a link back', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/instructions/INS-1/history')

        expect(await screen.findByTestId('timeline-v2')).toHaveTextContent('v2 · published')
        expect(within(screen.getByTestId('timeline-v1')).getByRole('link', { name: 'View v1' })).toHaveAttribute('href', '/instructions/INS-1?version=1')
        expect(versioningService.getVersionHistory).toHaveBeenCalledWith('tok', 'instructions', 'INS-1', null, 50)
        expect(screen.getByTestId('detail-back')).toHaveAttribute('href', '/instructions/INS-1')
    })
})

describe('InstructionUsedInPage', () => {
    test('your conversations that used it, and how many were deleted', async () => {
        mockBreakpoints.mockReturnValue(phone)
        renderAt('/instructions/INS-1/usage')

        const list = await screen.findByTestId('detail-conversations')
        expect(within(list).getByRole('link', { name: /Startup Pitch Review/ })).toHaveAttribute('href', '/chat/CONV1')
        expect(within(list).getByText(/^first used/)).toBeInTheDocument()
        expect(screen.getByText('Plus 5 conversations since deleted.')).toBeInTheDocument()
    })

    test('past the limit it says only the newest are listed', async () => {
        ;(instructionService.getInstructionUsage as jest.Mock).mockResolvedValueOnce({ ...USAGE, usageCount: 80, omitted: 30 })
        renderAt('/instructions/INS-1/usage')

        expect(await screen.findByText("Showing the newest 2. Older conversations aren't listed.")).toBeInTheDocument()
        expect(screen.queryByText(/since deleted/)).not.toBeInTheDocument()
    })

    test('never used, and a failed load, say so', async () => {
        ;(instructionService.getInstructionUsage as jest.Mock).mockResolvedValueOnce({ usageCount: 0, conversations: [] })
        const { unmount } = renderAt('/instructions/INS-1/usage')
        expect(await screen.findByText('Not used in a chat yet')).toBeInTheDocument()
        unmount()
        queryClient.clear()

        ;(instructionService.getInstructionUsage as jest.Mock).mockRejectedValueOnce(new Error('500'))
        renderAt('/instructions/INS-1/usage')
        expect(await screen.findByText("Couldn't load the usage.")).toBeInTheDocument()
    })
})
