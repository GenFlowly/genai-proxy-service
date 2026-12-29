import React from 'react'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import * as instructionService from '../../../services/instructionService'
import * as partService from '../../../services/partService'
import * as versioningService from '../../../services/versioningService'
import { useCustomerAgents } from '../../../hooks/queries/useCustomerAgents'
import { HostIdentity } from '../../../utils/macBridge'
import { ServerMessageError, serverMessageText } from '../../../utils/serverMessage'
import { editorView, typeInEditor } from '../../utils/codeMirror'
import { CITATIONS_TEXT, VC, desktop, mockAuth, mockLogin, part, renderAt, seedStore } from './instructionsPageHarness'

jest.mock('../../../components/navbar/Navbar', () => () => <div data-testid="navbar" />)
jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }))
const mockShowToast = jest.fn()
jest.mock('../../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }))
const mockBreakpoints = jest.fn()
jest.mock('../../../hooks/useResponsiveBreakpoints', () => ({ useResponsiveBreakpoints: () => mockBreakpoints() }))
const mockSetInstruction = jest.fn()
const mockSetPrompt = jest.fn()
jest.mock('../../../context/AIContext', () => ({ useAI: () => ({ setSelectedInstructionId: mockSetInstruction, setSystemPrompt: mockSetPrompt }) }))
const mockReset = jest.fn()
jest.mock('../../../context/ConversationContext', () => ({ useConversation: () => ({ resetConversation: mockReset }) }))
jest.mock('../../../hooks/queries/useCustomerAgents', () => ({ useCustomerAgents: jest.fn() }))
jest.mock('@genflowly/component-library', () => {
    const actual = jest.requireActual('@genflowly/component-library')
    return { ...actual, BlockEditor: jest.requireActual('../../utils/blockEditorSpy').default }
})

const HOST_USER = { id: 'host-dev-user', name: 'Host Dev User', email: 'host-dev-user@example.com' }
const IDENTITIES: Record<string, HostIdentity | null> = {
    none: null,
    local: { mode: 'local', user: { id: 'local', name: 'This Mac' } },
    cached: { mode: 'cached', user: HOST_USER },
    signedIn: { mode: 'signedIn', user: HOST_USER },
}
const SIGN_IN = serverMessageText({ code: 'LOGIN_REQUIRED', params: { feature: 'instructions' } })
const OFFLINE = serverMessageText({ code: 'OFFLINE', params: { feature: 'instructions' } })

function asIdentity(mode: keyof typeof IDENTITIES) {
    const identity = IDENTITIES[mode]
    mockAuth({ hostIdentity: identity, user: { sub: 'x', email: 'x', name: identity?.user.name ?? 'nkrt' } })
}

beforeEach(() => {
    jest.clearAllMocks()
    seedStore()
    mockBreakpoints.mockReturnValue(desktop)
    ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [] } })
    jest.spyOn(partService, 'listParts').mockImplementation(async (_t, scope) => ({ parts: scope === 'mine' ? [part('PRT-CIT', 'Citations', { version: 4, text: CITATIONS_TEXT })] : [], nextCursor: null }))
    jest.spyOn(partService, 'searchParts').mockResolvedValue({ parts: [] })
    jest.spyOn(partService, 'getPart').mockImplementation(async (_t, id) => {
        if (id === 'PRT-FAR') throw new ServerMessageError(SIGN_IN, 401, 'LOGIN_REQUIRED', { feature: 'instructions' })
        return part('PRT-CIT', 'Citations', { version: 4, text: CITATIONS_TEXT })
    })
    jest.spyOn(partService, 'getPartFollowers').mockResolvedValue({ followers: [], hidden: 0, failed: [] })
    jest.spyOn(partService, 'getPartSharedUsers').mockResolvedValue([])
    jest.spyOn(instructionService, 'getInstructionUsage').mockResolvedValue({ usageCount: 2, conversations: [] })
    jest.spyOn(instructionService, 'getInstructionSharedUsers').mockResolvedValue([])
    jest.spyOn(instructionService, 'searchInstructions').mockResolvedValue({ instructions: [] })
    jest.spyOn(versioningService, 'getDraft').mockResolvedValue({ publishedVersion: 4, draft: null })
    jest.spyOn(versioningService, 'getVersionHistory').mockResolvedValue({ type: 'instructions', entityId: 'INS-VC', publishedVersion: 4, versions: [] })
})

const location = () => screen.getByTestId('location').textContent

describe.each(['local', 'cached'] as const)('as %s (no account to reach)', mode => {
    const hint = mode === 'local' ? SIGN_IN : OFFLINE
    beforeEach(() => asIdentity(mode))

    test('the editor, versions and usage work; sharing says why it can\'t, and Created by is you', async () => {
        renderAt('/instructions/INS-VC')
        const details = await screen.findByTestId('instruction-details')
        expect(within(details).getByTestId('instruction-details-creator')).toHaveTextContent('Created byyou')
        expect(within(details).getByTestId('instruction-sharing-hint')).toHaveTextContent(hint)
        expect(within(details).queryByTestId('instruction-manage-sharing')).not.toBeInTheDocument()
        expect(instructionService.getInstructionSharedUsers).not.toHaveBeenCalled()
        expect(within(details).getByTestId('instruction-details-sharing'))
            .toHaveTextContent(mode === 'local' ? 'SharingOnly you' : "SharingCouldn't load who can open this.")
        expect(await within(screen.getByTestId('instruction-usage')).findByText('2')).toBeInTheDocument()
        expect(screen.getByTestId('instruction-commit')).toBeInTheDocument()
        expect(screen.getByTestId('instruction-sheet-meta')).toHaveTextContent('created by you')
    })

    test('the Parts card: Mine counts, Shared with me and the Library say why; their pages show the hint', async () => {
        renderAt('/instructions/INS-VC')
        const card = await screen.findByTestId('parts-card')
        await waitFor(() => expect(within(card).getByTestId('parts-row-mine')).toHaveTextContent('Mine1'))
        expect(within(card).getByTestId('parts-row-shared')).toHaveTextContent(`Shared with me${mode === 'local' ? 'sign in' : 'offline'}`)
        expect(within(card).getByTestId('parts-row-library')).toHaveTextContent(`Library${mode === 'local' ? 'sign in' : 'offline'}`)
        expect(partService.listParts).not.toHaveBeenCalledWith('tok', 'shared', expect.anything())

        await userEvent.click(within(card).getByTestId('parts-row-library'))
        expect(await screen.findByTestId('instructions-account-hint')).toHaveTextContent(hint)
        expect(partService.listParts).not.toHaveBeenCalledWith('tok', 'library', expect.anything())
        if (mode === 'local') {
            await userEvent.click(screen.getByTestId('instructions-account-hint-sign-in'))
            expect(mockLogin).toHaveBeenCalled()
        } else {
            expect(screen.queryByTestId('instructions-account-hint-sign-in')).not.toBeInTheDocument()
        }
        await userEvent.click(within(card).getByTestId('parts-row-shared'))
        expect(await screen.findByTestId('instructions-account-hint')).toHaveTextContent(hint)
    })

    test('the picker: Mine as usual, Shared with me and the Library say why, no Browse; a search runs on this Mac', async () => {
        renderAt('/instructions/INS-GPA')
        await userEvent.click(await screen.findByTestId('instruction-sheet-add-part'))
        const picker = await screen.findByTestId('part-picker')
        expect(await within(picker).findByTestId('part-picker-option-mine-PRT-CIT')).toBeInTheDocument()
        expect(within(picker).getByTestId('part-picker-shared-hint')).toHaveTextContent(hint)
        expect(within(picker).getByTestId('part-picker-library-hint')).toHaveTextContent(hint)
        expect(within(picker).queryByTestId('part-picker-browse')).not.toBeInTheDocument()
        await userEvent.type(within(picker).getByRole('combobox'), 'cit')
        await waitFor(() => expect(partService.searchParts).toHaveBeenCalled())
        expect(within(picker).getByTestId('part-picker-library-hint')).toHaveTextContent(hint)
    }, 15_000)

    test('the sidebar search runs on this Mac (I-9 rule 39)', async () => {
        jest.mocked(instructionService.searchInstructions).mockResolvedValue({ instructions: [VC] } as any)
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')
        await userEvent.type(screen.getByTestId('instructions-search'), 'vc')
        await waitFor(() => expect(instructionService.searchInstructions).toHaveBeenCalled())
    })

    test('a search the host refuses falls back to the list on the device', async () => {
        jest.mocked(instructionService.searchInstructions).mockRejectedValue(new ServerMessageError(hint, 401, mode === 'local' ? 'LOGIN_REQUIRED' : 'OFFLINE', { feature: 'search' }))
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet')
        await userEvent.type(screen.getByTestId('instructions-search'), 'general')
        await waitFor(() => expect(within(screen.getByTestId('instructions-card')).getAllByRole('button').map(row => row.textContent)).toEqual(['General Purpose Assistant131 chats']))
    })

    test('Use in a new chat starts a chat with the instruction picked', async () => {
        renderAt('/instructions/INS-VC')
        await userEvent.click(await screen.findByTestId('instruction-use-in-chat'))
        expect(mockSetInstruction).toHaveBeenCalledWith('INS-VC')
        expect(mockSetPrompt).toHaveBeenCalledWith(VC.instruction)
        expect(mockReset).toHaveBeenCalled()
        expect(location()).not.toBe('/build')
    })

    test('a part the host can only answer with the account says why, not that it doesn\'t exist', async () => {
        renderAt('/instructions/parts/PRT-FAR')
        expect(await screen.findByTestId('part-not-found')).toHaveTextContent(SIGN_IN)
    })

    test('a part of yours: Publish and Manage sharing say why', async () => {
        renderAt('/instructions/parts/PRT-CIT')
        expect(await screen.findByTestId('part-sharing-hint')).toHaveTextContent(hint)
        expect(screen.queryByTestId('part-publish')).not.toBeInTheDocument()
        expect(screen.getByTestId('part-details-creator')).toHaveTextContent('you')
    })
})

describe.each(['none', 'signedIn'] as const)('as %s', mode => {
    beforeEach(() => asIdentity(mode))

    test('no hints: sharing, the Library and Shared with me as on the website; Use in a new chat opens Chat', async () => {
        renderAt('/instructions/INS-VC')
        expect(await screen.findByTestId('instruction-manage-sharing')).toBeInTheDocument()
        expect(screen.queryByTestId('instruction-sharing-hint')).not.toBeInTheDocument()
        await waitFor(() => expect(partService.listParts).toHaveBeenCalledWith('tok', 'shared', expect.anything()))
        expect(screen.getByTestId('parts-row-library')).toHaveTextContent('Librarypublic')
        await userEvent.click(screen.getByTestId('instruction-use-in-chat'))
        expect(mockReset).toHaveBeenCalled()
        expect(location()).not.toBe('/build')
    })
})

test('a commit the host refuses for the account shows the hint as the reason', async () => {
    asIdentity('cached')
    jest.spyOn(versioningService, 'saveDraft').mockImplementation(async (_t, _k, _id, req: any) => ({
        publishedVersion: 4, draft: { baseVersion: req.baseVersion, rev: 1, updatedAt: 'now' },
    }))
    jest.spyOn(versioningService, 'commitDraft').mockRejectedValue(new versioningService.VersioningError(OFFLINE, 503, 'OFFLINE', { feature: 'instructions' }))
    renderAt('/instructions/INS-VC')
    typeInEditor(editorView(await screen.findByTestId('instruction-sheet-editor')), ' More.', { after: 'You are a VC.' })
    await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalled(), { timeout: 3000 })
    await userEvent.click(screen.getByTestId('instruction-commit'))
    await userEvent.click(screen.getByTestId('instruction-commit-confirm'))
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(OFFLINE))
})
