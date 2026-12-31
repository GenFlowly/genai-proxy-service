import React from 'react'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import * as instructionService from '../../../services/instructionService'
import * as moderationService from '../../../services/moderationService'
import * as partService from '../../../services/partService'
import * as versioningService from '../../../services/versioningService'
import { useCustomerAgents } from '../../../hooks/queries/useCustomerAgents'
import { InstructionUsageResponse } from '../../../models/instruction.models'
import { VersionSummary } from '../../../services/versioningService'
import { rememberInstruction } from '../../../pages/InstructionsPage/instructionPaths'
import { editorView, typeInEditor } from '../../utils/codeMirror'
import { upsertInstruction } from '../../../stores/instructionsStore'
import {
    ALL, CITATIONS_TEXT, GPA, PITCH_NEW_RULES, PITCH_OLD_RULES, PITCH_V1, PITCH_V2, QRE, VC,
    desktop, mockAuth, mockLogin, mockRefresh, part, phone, renderAt, seedStore,
} from './instructionsPageHarness'

jest.mock('../../../components/navbar/Navbar', () => () => <div data-testid="navbar" />)
jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }))

const mockShowToast = jest.fn()
jest.mock('../../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }))

const mockBreakpoints = jest.fn()
jest.mock('../../../hooks/useResponsiveBreakpoints', () => ({ useResponsiveBreakpoints: () => mockBreakpoints() }))

const mockSetInstruction = jest.fn()
const mockSetPrompt = jest.fn()
jest.mock('../../../context/AIContext', () => ({
    useAI: () => ({ setSelectedInstructionId: mockSetInstruction, setSystemPrompt: mockSetPrompt }),
}))
const mockReset = jest.fn()
jest.mock('../../../context/ConversationContext', () => ({ useConversation: () => ({ resetConversation: mockReset }) }))

jest.mock('../../../hooks/queries/useCustomerAgents', () => ({ useCustomerAgents: jest.fn() }))

jest.mock('@genflowly/component-library', () => {
    const actual = jest.requireActual('@genflowly/component-library')
    return { ...actual, BlockEditor: jest.requireActual('../../utils/blockEditorSpy').default }
})

jest.mock('../../../components/common/ShareModal/ShareModal', () => function MockShareModal(props: any) {
    if (!props.isOpen) return null
    return (
        <div data-testid="share-modal">
            <button onClick={() => props.onSave('SPECIFIC', [{ customerId: 'c1', username: 'ann', role: 'EDIT' }], [{ customerId: 'c2', username: 'bo' }])}>Save sharing</button>
        </div>
    )
})

const USAGE: InstructionUsageResponse = {
    usageCount: 44,
    lastUsedAt: '2026-11-30T13:04:00Z',
    conversations: [
        { conversationId: 'CONV1', title: "YC Startups' Rapid Growth Playbook", firstUsedAt: '2026-11-30T12:00:00Z' },
        { conversationId: 'CONV2', title: 'Founders Blinded by Conviction', firstUsedAt: '2026-11-29T12:00:00Z' },
        { conversationId: 'CONV3', title: 'Forked AI VC advisor', firstUsedAt: '2026-11-28T12:00:00Z' },
        { conversationId: 'CONV4', title: 'AI VC advisor', firstUsedAt: '2026-11-28T11:00:00Z' },
        { conversationId: 'CONV5', title: 'Fifth chat', firstUsedAt: '2026-11-27T11:00:00Z' },
    ],
    omitted: 0,
}

const summary = (version: number, reason: string, extra: Partial<VersionSummary> = {}): VersionSummary => ({
    version, reason, createdAt: `2026-11-${String(version * 5).padStart(2, '0')}T12:00:00Z`, authorId: 'C1', ...extra,
})

const HISTORY = [
    summary(4, 'PART_UPDATED', { details: { partId: 'PRT-CIT', from: '3', to: '4' } }),
    summary(3, 'COMMITTED', { message: 'Added Concise markdown answers' }),
    summary(2, 'COMMITTED'),
    summary(1, 'CREATED'),
]

beforeEach(() => {
    jest.clearAllMocks()
    seedStore()
    mockAuth()
    mockBreakpoints.mockReturnValue(desktop)
    ;(useCustomerAgents as jest.Mock).mockReturnValue({
        data: {
            agents: [
                { graphId: 'G1', nodes: [{ nodeId: 'n', nodeType: 'llm', name: 'a', config: JSON.stringify({ instruction_id: 'INS-QRE' }) }] },
                { graphId: 'G2', nodes: [{ nodeId: 'n', nodeType: 'llm', name: 'b', config: JSON.stringify({ instruction_id: 'INS-QRE' }) }, { nodeId: 'm', nodeType: 'x', name: 'c', config: 'not json' }] },
            ],
        },
    })
    jest.spyOn(partService, 'listParts').mockImplementation(async (_t, scope) => ({
        parts: scope === 'mine'
            ? [part('PRT-CIT', 'Citations'), part('PRT-OUT', 'Output format'), part('PRT-TR', 'Traits')]
            : [part('PRT-OPT', 'Options risk rules', { role: 'VIEW', creatorId: 'C2', creatorName: 'alex', visibility: 'shared' })],
        nextCursor: null,
    }))
    jest.spyOn(instructionService, 'getCustomerInstructions').mockResolvedValue({ instructions: ALL })
    jest.spyOn(instructionService, 'getInstructionUsage').mockResolvedValue(USAGE)
    jest.spyOn(instructionService, 'getInstructionSharedUsers').mockResolvedValue([])
    jest.spyOn(instructionService, 'getInstructionVersion').mockImplementation(async (_t, id, version) => ({
        ...VC, id, version, name: `${VC.name} v${version}`, blocks: [{ type: 'text', text: `Text of v${version}` }], parts: [],
    }))
    jest.spyOn(instructionService, 'searchInstructions').mockResolvedValue({ instructions: [GPA, { ...GPA, version: 1 }] })
    jest.spyOn(instructionService, 'deleteInstruction').mockResolvedValue(undefined)
    jest.spyOn(instructionService, 'shareInstruction').mockResolvedValue(undefined)
    jest.spyOn(instructionService, 'unshareInstruction').mockResolvedValue(undefined)
    jest.spyOn(moderationService, 'getSharedItemOwner').mockResolvedValue({ ownerCustomerId: 'C9', ownerName: 'Maria', ownerUsername: 'maria' } as any)
    jest.spyOn(versioningService, 'getDraft').mockResolvedValue({ publishedVersion: 4, draft: null })
    jest.spyOn(versioningService, 'saveDraft').mockImplementation(async (_t, _k, _id, req: any) => ({
        publishedVersion: 4, draft: { baseVersion: req.baseVersion, rev: (req.rev ?? 0) + 1, updatedAt: 'now' },
    }))
    jest.spyOn(versioningService, 'commitDraft').mockResolvedValue({ version: 5 })
    jest.spyOn(versioningService, 'discardDraft').mockResolvedValue({ publishedVersion: 4, draft: null })
    jest.spyOn(versioningService, 'restoreVersion').mockImplementation(async (_t, _k, _id, req): Promise<any> => ({
        publishedVersion: 4,
        draft: { baseVersion: 4, rev: 1, updatedAt: 'now', restoredFrom: req.version },
        snapshot: { name: VC.name, blocks: [{ type: 'text', text: `Text of v${req.version}` }] },
    }))
    jest.spyOn(versioningService, 'getVersion').mockImplementation(async (_t, _k, _id, version): Promise<any> => ({
        summary: { version, reason: 'COMMITTED', createdAt: '2026-11-30T12:00:00Z', authorId: 'C1' }, snapshot: { name: VC.name, blocks: [], frozen: {} }, text: '',
    }))
    jest.spyOn(versioningService, 'getVersionHistory').mockResolvedValue({
        type: 'instructions', entityId: 'INS-VC', publishedVersion: 4, versions: HISTORY, draft: null,
    })
    jest.spyOn(window, 'confirm').mockReturnValue(true)
})

const rows = () => within(screen.getByTestId('instructions-card')).getAllByRole('button').map(row => row.textContent)
const location = () => screen.getByTestId('location').textContent

describe('the sidebar', () => {
    test('every instruction with its use, drafts first, then the most recently used; the open one is active', async () => {
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')

        expect(rows()).toEqual([
            'Untitleddraft',
            'General Purpose Assistant131 chats',
            'Early-Stage AI/Tech VC44 chats',
            'Query Rewrite Expert2 agents',
            'Shared Reviewerv3',
        ])
        expect(within(screen.getByTestId('instructions-card')).getByText('Instructions · 5')).toBeInTheDocument()
        expect(screen.getByTestId('instruction-row-INS-VC')).toHaveAttribute('aria-current', 'page')
        await userEvent.click(screen.getByTestId('instruction-row-INS-GPA'))
        expect(location()).toBe('/instructions/INS-GPA')
    })

    test('the Parts card counts Mine and Shared with me, and opens the lists', async () => {
        renderAt('/instructions/INS-VC')
        const card = await screen.findByTestId('parts-card')
        await waitFor(() => expect(within(card).getByTestId('parts-row-mine')).toHaveTextContent('Mine3'))
        expect(within(card).getByTestId('parts-row-shared')).toHaveTextContent('Shared with me1')
        expect(within(card).getByTestId('parts-row-library')).toHaveTextContent('Librarypublic')
        expect(partService.listParts).toHaveBeenCalledWith('tok', 'mine', { limit: 100 })

        await userEvent.click(within(card).getByTestId('parts-row-shared'))
        expect(location()).toBe('/instructions/parts?scope=shared')
        expect(screen.getByTestId('parts-row-shared')).toHaveAttribute('aria-current', 'page')
        await userEvent.click(screen.getByTestId('parts-row-library'))
        expect(location()).toBe('/instructions/parts/library')
    })

    test('one character filters by name here; two or more ask the server, once per instruction', async () => {
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')
        const search = screen.getByTestId('instructions-search')

        await userEvent.type(search, 'q')
        expect(rows()).toEqual(['Query Rewrite Expert2 agents'])
        expect(instructionService.searchInstructions).not.toHaveBeenCalled()

        await userEvent.clear(search)
        await userEvent.type(search, 'help')
        await waitFor(() => expect(rows()).toEqual(['General Purpose Assistant131 chats']))
        expect(instructionService.searchInstructions).toHaveBeenCalledWith('tok', 'help')
    })

    test('a search by keyword says what a key adds, and only while searching', async () => {
        ;(instructionService.searchInstructions as jest.Mock).mockResolvedValue({ instructions: [GPA], notice: 'SEARCH_KEYWORD_ONLY' })
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')
        const search = screen.getByTestId('instructions-search')
        await userEvent.type(search, 'help')
        expect(await screen.findByTestId('search-notice')).toHaveTextContent('Results by keyword. Add an embedding key for meaning-based search.')
        await userEvent.clear(search)
        expect(screen.queryByTestId('search-notice')).not.toBeInTheDocument()
    })

    test('a failed search says so', async () => {
        ;(instructionService.searchInstructions as jest.Mock).mockRejectedValue(new Error('down'))
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')
        await userEvent.type(screen.getByTestId('instructions-search'), 'zz')
        expect(await screen.findByText("Couldn't search your instructions.")).toBeInTheDocument()
    })

    test('the sidebar and the dock collapse to rails and come back', async () => {
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')
        await userEvent.click(screen.getByTestId('instructions-sidebar-collapse'))
        expect(screen.getByTestId('instructions-sidebar-rail')).toBeInTheDocument()
        await userEvent.click(screen.getByTestId('instruction-dock-collapse'))
        expect(screen.getByTestId('instruction-dock-rail')).toBeInTheDocument()
        await userEvent.click(screen.getByTestId('instruction-dock-rail-usage'))
        expect(screen.getByTestId('instruction-dock')).toBeInTheDocument()
        await userEvent.click(screen.getByTestId('instructions-rail-new'))
        expect(location()).toBe('/instructions/new')
    })
})

describe('routes', () => {
    test('/instructions opens the instruction opened last', async () => {
        rememberInstruction('C1', 'INS-QRE')
        renderAt('/instructions')
        await waitFor(() => expect(location()).toBe('/instructions/INS-QRE'))
    })

    test('/instructions opens the newest when none was opened, and the empty sheet when there are none', async () => {
        seedStore([GPA, QRE])
        const { unmount } = renderAt('/instructions')
        await waitFor(() => expect(location()).toBe('/instructions/INS-GPA'))
        unmount()

        seedStore([])
        renderAt('/instructions')
        await waitFor(() => expect(location()).toBe('/instructions/new'))
        expect(await screen.findByTestId('instruction-sheet-title')).toHaveAttribute('placeholder', 'Name this instruction')
    })

    test('the old /edit address opens the sheet, and its ?version restores that version', async () => {
        const { unmount } = renderAt('/instructions/INS-VC/edit')
        await waitFor(() => expect(location()).toBe('/instructions/INS-VC'))
        unmount()
        renderAt('/instructions/INS-VC/edit?version=2')
        await waitFor(() => expect(location()).toBe('/instructions/INS-VC?restore=2'))
    })

    test('an instruction you cannot see says so; a signed-out visitor is sent to sign in', async () => {
        const { unmount } = renderAt('/instructions/INS-GONE')
        expect(await screen.findByText("This instruction doesn't exist, or it isn't shared with you.")).toBeInTheDocument()
        unmount()
        mockAuth({ isAuthenticated: false, isSignedOut: true })
        renderAt('/instructions/INS-GONE')
        await waitFor(() => expect(mockLogin).toHaveBeenCalledWith({ appState: { returnTo: '/' } }))
    })

    test('history and usage open inside the page, with the sidebar and the dock', async () => {
        const { unmount } = renderAt('/instructions/INS-VC/history')
        expect(await screen.findByTestId('timeline-v4')).toHaveTextContent('Citations v4 · automatic')
        expect(screen.getByTestId('timeline-v1')).toHaveTextContent('Created')
        expect(screen.getByTestId('instructions-sidebar')).toBeInTheDocument()
        expect(screen.getByTestId('instruction-dock')).toBeInTheDocument()
        unmount()

        renderAt('/instructions/INS-VC/usage')
        const view = await screen.findByTestId('instruction-usage-view')
        expect(await within(view).findByText("YC Startups' Rapid Growth Playbook")).toBeInTheDocument()
        expect(within(view).getByText('Fifth chat')).toBeInTheDocument()
        expect(within(view).getByText('44 chats · last Nov 30, 2026')).toBeInTheDocument()
    })

    test('the parts pages open in the same frame', async () => {
        renderAt('/instructions/parts/library')
        expect(await screen.findByTestId('parts-panel')).toHaveTextContent('Instructions › Library')
        expect(screen.getByTestId('instructions-sidebar')).toBeInTheDocument()
    })
})

describe('the dock', () => {
    test('a committed instruction: Details, Usage with four chats, and Versions with their reasons', async () => {
        renderAt('/instructions/INS-VC')
        const details = await screen.findByTestId('instruction-details')
        expect(within(details).getByTestId('instruction-details-version')).toHaveTextContent('Versionv4 · Nov 30, 2026')
        expect(within(details).getByTestId('instruction-details-creator')).toHaveTextContent('Created bynkrt')
        await waitFor(() => expect(within(details).getByTestId('instruction-details-sharing')).toHaveTextContent('SharingOnly you'))

        const usage = screen.getByTestId('instruction-usage')
        expect(await within(usage).findByText('44')).toBeInTheDocument()
        expect(within(usage).getAllByRole('link').filter(link => link.getAttribute('href')?.startsWith('/chat/'))).toHaveLength(4)
        expect(within(usage).getByTestId('instruction-see-all-usage')).toHaveAttribute('href', '/instructions/INS-VC/usage')

        const versions = screen.getByTestId('instruction-versions')
        expect(await within(versions).findByTestId('instruction-version-4')).toHaveTextContent('Citations v4 · automatic')
        expect(within(versions).getByTestId('instruction-version-3')).toHaveTextContent('Added Concise markdown answers')
        expect(within(versions).getByTestId('instruction-version-1')).toHaveTextContent('Created')
        expect(within(versions).getByTestId('instruction-version-4')).toHaveAttribute('aria-current', 'page')
        expect(within(versions).queryByTestId('instruction-version-draft')).not.toBeInTheDocument()

        await userEvent.click(within(versions).getByTestId('instruction-version-3'))
        expect(location()).toBe('/instructions/INS-VC?version=3')
        expect(await screen.findByTestId('instruction-older')).toHaveTextContent('This is v3. Chats use the latest, v4.')
        const past = await screen.findByTestId('instruction-sheet-editor')
        await waitFor(() => expect(past).toHaveTextContent('Text of v3'))
        expect(editorView(past).state.readOnly).toBe(true)
        await userEvent.click(screen.getByTestId('instruction-restore'))
        expect(location()).toBe('/instructions/INS-VC?restore=3')
    })

    test('an automatic version names a part the instruction no longer holds from that version\'s frozen map', async () => {
        ;(versioningService.getVersionHistory as jest.Mock).mockResolvedValue({
            type: 'instructions', entityId: 'INS-VC', publishedVersion: 4, draft: null,
            versions: [
                summary(4, 'PART_REMOVED', { details: { partId: 'PRT-GONE' } }),
                summary(3, 'PART_UPDATED', { details: { partId: 'PRT-GONE', from: '1', to: '2' }, authorId: 'C2', authorName: 'maria' }),
                ...HISTORY.slice(2),
            ],
        })
        jest.spyOn(versioningService, 'getVersion').mockImplementation(async (_t, _k, _id, version) => ({
            summary: summary(version, 'X'), text: '',
            snapshot: version === 3 ? { frozen: { 'PRT-GONE': { name: 'Old citations', version: 2, text: 'x' } } } : { frozen: {} },
        }))
        renderAt('/instructions/INS-VC')
        await waitFor(() => expect(screen.getByTestId('instruction-version-3')).toHaveTextContent('Old citations v2 by maria · automatic'))
        expect(screen.getByTestId('instruction-version-4')).toHaveTextContent('Old citations became text · automatic')
    })

    test('a draft not committed yet: no version, no Usage, and a Draft row', async () => {
        jest.spyOn(versioningService, 'getDraft').mockResolvedValue({
            publishedVersion: 0, draft: { baseVersion: 0, rev: 1, updatedAt: 'now' }, snapshot: { name: 'Seed Pitch Reviewer', blocks: [{ type: 'text', text: 'You review decks.' }] },
        })
        renderAt('/instructions/INS-NEW')
        const details = await screen.findByTestId('instruction-details')
        expect(within(details).getByTestId('instruction-details-version')).toHaveTextContent('Versionnone yet')
        expect(within(details).queryByTestId('instruction-manage-sharing')).not.toBeInTheDocument()
        expect(screen.queryByTestId('instruction-usage')).not.toBeInTheDocument()
        expect(await screen.findByTestId('instruction-version-draft')).toHaveTextContent('Draftnot committed yet')
        expect(screen.getByTestId('instruction-version')).toHaveTextContent('Draft · not committed yet')
        expect(screen.getByTestId('instruction-sheet-meta')).toHaveTextContent('Not committed yet · only you can see it')
        await waitFor(() => expect(screen.getByTestId('instruction-row-INS-NEW')).toHaveTextContent('Seed Pitch Reviewerdraft'))
    })

    test('a draft of a committed instruction counts its changes', async () => {
        jest.spyOn(versioningService, 'getDraft').mockResolvedValue({
            publishedVersion: 4,
            draft: { baseVersion: 4, rev: 2, updatedAt: 'now' },
            snapshot: { name: VC.name, blocks: [{ type: 'text', text: 'Your profession -\n1. You are a VC investor.' }, { type: 'part', partId: 'PRT-CIT', version: 4 }] },
        })
        renderAt('/instructions/INS-VC')
        expect(await screen.findByTestId('instruction-version-draft')).toHaveTextContent('Draft2 changes since v4')
        expect(screen.getByTestId('instruction-version')).toHaveTextContent('Draft · changes since v4')
    })

    test('who can use it isn\'t "Only you" before the list is read, nor when it can\'t be', async () => {
        const answers: ((error?: Error) => void)[] = []
        jest.mocked(instructionService.getInstructionSharedUsers).mockImplementation(() => new Promise((resolve, reject) => {
            answers.push(error => error ? reject(error) : resolve([]))
        }))
        renderAt('/instructions/INS-VC')
        const sharing = await screen.findByTestId('instruction-details-sharing')
        expect(sharing).toHaveTextContent('SharingLoading…')
        await waitFor(() => expect(answers).toHaveLength(1))
        await act(async () => answers[0](new Error('network')))
        await waitFor(() => expect(sharing).toHaveTextContent("SharingCouldn't load who can open this."))

        await userEvent.click(screen.getByTestId('instruction-manage-sharing'))
        await userEvent.click(screen.getByText('Save sharing'))
        await waitFor(() => expect(answers).toHaveLength(2))
        await act(async () => answers[1]())
        await waitFor(() => expect(sharing).toHaveTextContent('SharingOnly you'))
    })

    test('a list that can\'t be read again after a save is not shown as it was before', async () => {
        renderAt('/instructions/INS-VC')
        const sharing = await screen.findByTestId('instruction-details-sharing')
        await waitFor(() => expect(sharing).toHaveTextContent('SharingOnly you'))
        jest.mocked(instructionService.getInstructionSharedUsers).mockRejectedValue(new Error('network'))
        await userEvent.click(screen.getByTestId('instruction-manage-sharing'))
        await userEvent.click(screen.getByText('Save sharing'))
        await waitFor(() => expect(sharing).toHaveTextContent("SharingCouldn't load who can open this."))
    })

    test('an instruction never committed is only yours, without asking', async () => {
        renderAt('/instructions/new')
        expect(await screen.findByTestId('instruction-details-sharing')).toHaveTextContent('SharingOnly you')
        expect(instructionService.getInstructionSharedUsers).not.toHaveBeenCalled()
    })

    test('Manage sharing saves who can use it', async () => {
        renderAt('/instructions/INS-VC')
        await userEvent.click(await screen.findByTestId('instruction-manage-sharing'))
        await userEvent.click(screen.getByText('Save sharing'))
        await waitFor(() => expect(instructionService.shareInstruction).toHaveBeenCalledWith('tok', 'INS-VC', 'c1', 'EDIT'))
        expect(mockShowToast).toHaveBeenCalledWith('Sharing saved.')
    })

    test('someone who could not be removed: it says who can still use it, saves the rest, and reads the list again', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => { })
        ;(instructionService.unshareInstruction as jest.Mock).mockImplementation(async (_t, _id, customerId) => { if (customerId === 'c2') throw new Error('network') })
        renderAt('/instructions/INS-VC')
        await userEvent.click(await screen.findByTestId('instruction-manage-sharing'))
        const read = (instructionService.getInstructionSharedUsers as jest.Mock).mock.calls.length
        await userEvent.click(screen.getByText('Save sharing'))
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Can still open it: @bo.'))
        expect(instructionService.shareInstruction).toHaveBeenCalledWith('tok', 'INS-VC', 'c1', 'EDIT')
        expect(mockShowToast).not.toHaveBeenCalledWith('Sharing saved.')
        await waitFor(() => expect(instructionService.getInstructionSharedUsers).toHaveBeenCalledTimes(read + 1))
    })
})

describe('the sub-bar', () => {
    test('the crumb, the version, History, and Use in a new chat opening Chat with the instruction', async () => {
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')
        expect(screen.getByTestId('sub-bar-title')).toHaveTextContent('Instructions › Early-Stage AI/Tech VC')
        expect(screen.getByTestId('instruction-version')).toHaveTextContent('v4')
        expect(screen.getByTestId('instruction-commit')).toBeDisabled()

        await userEvent.click(screen.getByTestId('instruction-use-in-chat'))
        expect(mockSetInstruction).toHaveBeenCalledWith('INS-VC')
        expect(mockSetPrompt).toHaveBeenCalledWith(VC.instruction)
        expect(mockReset).toHaveBeenCalled()

        await userEvent.click(screen.getByTestId('instruction-history'))
        expect(location()).toBe('/instructions/INS-VC/history')
    })

    test('an edit saves the draft; Commit opens the strip and makes v5, which the page then shows', async () => {
        renderAt('/instructions/INS-VC')
        typeInEditor(editorView(await screen.findByTestId('instruction-sheet-editor')), ' Be brief.', { after: 'You are a VC.' })
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalled(), { timeout: 3000 })
        expect(screen.getByTestId('instruction-version')).toHaveTextContent('Draft · changes since v4')

        await userEvent.click(screen.getByTestId('instruction-commit'))
        expect(screen.getByTestId('instruction-commit-panel')).toHaveTextContent('Commit makes your draft v5, the version chats run.')
        await userEvent.type(screen.getByTestId('instruction-commit-message'), 'Shorter answers')
        jest.spyOn(instructionService, 'getInstructionVersion').mockResolvedValue({
            ...VC, version: 5, createdAt: new Date().toISOString(), blocks: [{ type: 'text', text: 'Your profession -\n1. You are a VC. Be brief.' }, VC.blocks![1]],
        })
        ;(versioningService.getVersionHistory as jest.Mock).mockResolvedValue({
            type: 'instructions', entityId: 'INS-VC', publishedVersion: 5, versions: [summary(5, 'COMMITTED', { message: 'Shorter answers' }), ...HISTORY], draft: null,
        })
        await userEvent.click(screen.getByTestId('instruction-commit-confirm'))

        await waitFor(() => expect(screen.getByTestId('instruction-version')).toHaveTextContent('v5'))
        expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-VC', expect.objectContaining({ message: 'Shorter answers' }))
        expect(mockShowToast).toHaveBeenCalledWith('Committed as v5')
        expect(screen.queryByTestId('instruction-commit-panel')).not.toBeInTheDocument()
        expect(screen.getByTestId('instruction-sheet-meta')).toHaveTextContent('v5 · committed just now · created by nkrt')
        expect(await screen.findByTestId('instruction-version-5')).toHaveTextContent('Shorter answers')
    })

    test('the owner deletes from the menu; an uncommitted draft is discarded from it', async () => {
        const { unmount } = renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')
        await userEvent.click(screen.getByTestId('instruction-more'))
        await userEvent.click(screen.getByTestId('instruction-menu-delete'))
        const asked = screen.getByTestId('instruction-confirm')
        expect(asked).toHaveTextContent('Delete this instruction? Nobody can use it after this.')
        expect(screen.getByRole('heading', { name: 'Delete instruction' })).toBeInTheDocument()
        await userEvent.click(screen.getByTestId('instruction-confirm-cancel'))
        expect(screen.queryByTestId('instruction-confirm')).not.toBeInTheDocument()
        expect(instructionService.deleteInstruction).not.toHaveBeenCalled()
        await userEvent.click(screen.getByTestId('instruction-more'))
        await userEvent.click(screen.getByTestId('instruction-menu-delete'))
        expect(screen.getByTestId('instruction-confirm-confirm')).toHaveTextContent('Delete')
        await userEvent.click(screen.getByTestId('instruction-confirm-confirm'))
        await waitFor(() => expect(instructionService.deleteInstruction).toHaveBeenCalledWith('tok', 'INS-VC'))
        expect(window.confirm).not.toHaveBeenCalled()
        unmount()

        jest.spyOn(versioningService, 'getDraft').mockResolvedValue({
            publishedVersion: 0, draft: { baseVersion: 0, rev: 3, updatedAt: 'now' }, snapshot: { name: '', blocks: [{ type: 'text', text: 'Half a thought' }] },
        })
        renderAt('/instructions/INS-NEW')
        await waitFor(() => expect(screen.getByTestId('instruction-sheet-editor')).toHaveTextContent('Half a thought'))
        await userEvent.click(screen.getByTestId('instruction-more'))
        await userEvent.click(screen.getByTestId('instruction-menu-discard'))
        expect(screen.getByTestId('instruction-confirm')).toHaveTextContent('Discard this instruction? It was never committed, so it goes away.')
        await userEvent.click(screen.getByTestId('instruction-confirm-confirm'))
        await waitFor(() => expect(versioningService.discardDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-NEW', 3))
        await waitFor(() => expect(location()).not.toBe('/instructions/INS-NEW'))
        expect(screen.queryByTestId('instruction-row-INS-NEW')).not.toBeInTheDocument()
    })

    test('view-only access: the sheet reads only, no Commit, Report and Block in the menu', async () => {
        renderAt('/instructions/INS-SH')
        expect(await screen.findByTestId('instruction-read-only')).toBeInTheDocument()
        expect(screen.getByTestId('instruction-sheet-title')).toHaveAttribute('readonly')
        expect(screen.queryByTestId('instruction-commit')).not.toBeInTheDocument()
        expect(versioningService.getDraft).not.toHaveBeenCalled()
        await waitFor(() => expect(screen.getByTestId('instruction-details-creator')).toHaveTextContent('@maria'))
        await userEvent.click(screen.getByTestId('instruction-more'))
        expect(screen.getByTestId('instruction-more-menu')).toHaveTextContent(/Report/)
        expect(screen.getByTestId('instruction-details-sharing')).toHaveTextContent('Shared with you · view only')
    })
})

describe('phone', () => {
    beforeEach(() => mockBreakpoints.mockReturnValue(phone))

    test('no sidebar or dock: the sheet full width, then rows for Details, Usage and Versions', async () => {
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')
        expect(screen.queryByTestId('instructions-sidebar')).not.toBeInTheDocument()
        expect(screen.queryByTestId('instruction-dock')).not.toBeInTheDocument()
        await waitFor(() => expect(screen.getByTestId('detail-row-details')).toHaveTextContent('v4 · Only you'))
        await waitFor(() => expect(screen.getByTestId('detail-row-usage')).toHaveTextContent('44 chats · last Nov 30, 2026'))
        expect(screen.getByTestId('detail-row-usage')).toHaveAttribute('href', '/instructions/INS-VC/usage')
        expect(screen.getByTestId('detail-row-versions')).toHaveAttribute('href', '/instructions/INS-VC/history')
        // The bar folds History into its menu by container query, which jsdom doesn't run
        await userEvent.click(screen.getByTestId('instruction-history'))
        expect(location()).toBe('/instructions/INS-VC/history')
    })

    test('the sub-bar names the instruction and holds the actions: no version status, Use in a new chat as an icon', async () => {
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')

        const bar = screen.getByTestId('instruction-sub-bar')
        expect(within(bar).getByTestId('sub-bar-title')).toHaveTextContent(/^Early-Stage AI\/Tech VC$/)
        expect(screen.queryByTestId('instruction-version')).not.toBeInTheDocument()
        const chat = screen.getByTestId('instruction-use-in-chat')
        expect(chat).toHaveAccessibleName('Use in a new chat')
        expect(chat).toHaveTextContent(/^$/)
        expect(screen.getByTestId('instruction-sheet-meta')).toHaveTextContent(/^v4 · committed/)
    })

    test('a draft that could not be saved says so above the sheet', async () => {
        ;(versioningService.saveDraft as jest.Mock).mockRejectedValue(new Error("Couldn't save the draft."))
        renderAt('/instructions/INS-VC')
        const sheet = await screen.findByTestId('instruction-sheet-editor')
        expect(screen.queryByTestId('instruction-save-failed')).not.toBeInTheDocument()

        typeInEditor(editorView(sheet), ' More.')

        expect(await screen.findByTestId('instruction-save-failed', {}, { timeout: 3000 })).toHaveTextContent("Couldn't save the draft.")
        await waitFor(() => expect(screen.getByTestId('detail-row-versions')).toHaveTextContent('1 change since v4'))
    })

    test('the L2 Menu holds the same cards', async () => {
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')
        await userEvent.click(screen.getByRole('button', { name: /menu/i }))
        const card = await screen.findByTestId('instructions-card-menu')
        await userEvent.click(within(card).getByTestId('instruction-row-INS-GPA'))
        expect(location()).toBe('/instructions/INS-GPA')
    })
})

test('dark theme: the page sets no colours of its own', async () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    try {
        const { container } = renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-version-4')
        await screen.findByTestId('instruction-sheet-words')
        await act(async () => {})
        const inline = Array.from(container.querySelectorAll<HTMLElement>('[style]'))
            .map(element => (element.getAttribute('style') ?? '').replace(/background-color:\s*currentColor;?/g, ''))
            .filter(style => /(^|;)\s*(color|background|background-color|border-color)\s*:/i.test(style))
        expect(inline).toEqual([])
        // Ids made from counters depend on the tests before
        container.querySelectorAll('[id^="sidebar-widget-body-"]').forEach(element => element.setAttribute('id', 'sidebar-widget-body'))
        expect(screen.getByTestId('instruction-sub-bar')).toMatchSnapshot()
        expect(screen.getByTestId('instruction-details')).toMatchSnapshot()
    } finally {
        document.documentElement.removeAttribute('data-theme')
    }
})

test('the part box shows the text its part rendered with', async () => {
    renderAt('/instructions/INS-VC')
    const box = await screen.findByTestId('part-box-1')
    expect(within(box).getByTestId('part-box-1-text')).toHaveTextContent(CITATIONS_TEXT.replace('\n', ' '))
    expect(within(box).getByTestId('part-box-1-owner')).toHaveTextContent('yours')
})

test('signed out, the list is fetched without a session and nothing asks the account', async () => {
    mockAuth({ isAuthenticated: false, isSignedOut: true, customerId: null, cacheVersions: null })
    renderAt('/instructions/INS-VC')
    await screen.findByTestId('instruction-sheet')
    expect(partService.listParts).not.toHaveBeenCalled()
    expect(screen.queryByTestId('parts-card')).not.toBeInTheDocument()
})

describe('an instruction a part commit re-rendered', () => {
    const PART_V3 = part('PRT-PITCH', '[ui-test] Citations', { version: 3, text: PITCH_NEW_RULES })
    const pitchHistory = (publishedVersion: number) => ({
        type: 'instructions', entityId: 'INS-PITCH', publishedVersion, draft: null,
        versions: [
            ...(publishedVersion > 1 ? [summary(2, 'PART_UPDATED', { details: { partId: 'PRT-PITCH', from: '2', to: '3' } })] : []),
            summary(1, 'CREATED'),
        ],
    })
    const boxText = async () => (await screen.findByTestId(/^part-box-\d+-text$/)).textContent?.replace(/\s+/g, ' ')
    const flat = (text: string) => text.replace(/\s+/g, ' ')

    beforeEach(() => {
        jest.spyOn(partService, 'getPart').mockResolvedValue(PART_V3)
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue({ publishedVersion: 1, draft: null })
        // The list's entry names no parts: the automatic version's name comes from its frozen map.
        jest.spyOn(versioningService, 'getVersion').mockImplementation(async (_t, _k, _id, version) => ({
            summary: summary(version, 'PART_UPDATED'), text: '',
            snapshot: { frozen: { 'PRT-PITCH': { name: '[ui-test] Citations', version: 3, text: PITCH_NEW_RULES } } },
        }))
    })

    test('the list without its parts at v2: the box reads the part and shows v3', async () => {
        seedStore([...ALL, { ...PITCH_V2, parts: [] }])
        ;(versioningService.getVersionHistory as jest.Mock).mockResolvedValue(pitchHistory(2))
        renderAt('/instructions/INS-PITCH')

        await waitFor(async () => expect(await boxText()).toBe(flat(PITCH_NEW_RULES)))
        expect(partService.getPart).toHaveBeenCalledWith('tok', 'PRT-PITCH')
        expect(screen.getByTestId('instruction-sheet-meta')).toHaveTextContent(/^v2 · committed/)
    })

    test('painted from v1, then the list at v2 without its parts: the box moves to v3 with the meta', async () => {
        seedStore([...ALL, PITCH_V1])
        ;(versioningService.getVersionHistory as jest.Mock).mockResolvedValue(pitchHistory(1))
        renderAt('/instructions/INS-PITCH')
        await waitFor(async () => expect(await boxText()).toBe(flat(PITCH_OLD_RULES)))
        expect(partService.getPart).not.toHaveBeenCalled()

        ;(versioningService.getVersionHistory as jest.Mock).mockResolvedValue(pitchHistory(2))
        act(() => upsertInstruction({ ...PITCH_V2, parts: [] }))

        await waitFor(async () => expect(await boxText()).toBe(flat(PITCH_NEW_RULES)))
        expect(partService.getPart).toHaveBeenCalledTimes(1)
        expect(screen.getByTestId('instruction-sheet-meta')).toHaveTextContent(/^v2 · committed/)
        const versions = screen.getByTestId('instruction-versions')
        expect(await within(versions).findByTestId('instruction-version-2')).toHaveAttribute('aria-current', 'page')
        expect(within(versions).getByTestId('instruction-version-2')).toHaveTextContent('[ui-test] Citations v3 · automatic')
    })

    test('the list still at v1 while the versions say v2: the list catches up once, and the sheet with it', async () => {
        seedStore([...ALL, PITCH_V1])
        ;(versioningService.getVersionHistory as jest.Mock).mockResolvedValue(pitchHistory(2))
        mockRefresh.mockImplementation(async () => upsertInstruction(PITCH_V2))
        renderAt('/instructions/INS-PITCH')

        await waitFor(() => expect(screen.getByTestId('instruction-sheet-meta')).toHaveTextContent(/^v2 · committed/))
        await waitFor(async () => expect(await boxText()).toBe(flat(PITCH_NEW_RULES)))
        expect(mockRefresh).toHaveBeenCalledTimes(1)
        expect(partService.getPart).not.toHaveBeenCalled()
        expect(within(screen.getByTestId('instruction-versions')).getByTestId('instruction-version-2')).toHaveAttribute('aria-current', 'page')
        mockRefresh.mockReset()
    })
})
