import React from 'react'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import * as instructionService from '../../../services/instructionService'
import * as partService from '../../../services/partService'
import * as versioningService from '../../../services/versioningService'
import { useCustomerAgents } from '../../../hooks/queries/useCustomerAgents'
import { ServerMessageError } from '../../../utils/serverMessage'
import { sheetBlocks } from '../../utils/blockEditorSpy'
import { GPA, desktop, mockAuth, part, renderAt, seedStore } from './instructionsPageHarness'

jest.mock('../../../components/navbar/Navbar', () => () => <div data-testid="navbar" />)
jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }))
jest.mock('../../../context/ToastContext', () => ({ useToast: () => ({ showToast: jest.fn() }) }))
const mockBreakpoints = jest.fn()
jest.mock('../../../hooks/useResponsiveBreakpoints', () => ({ useResponsiveBreakpoints: () => mockBreakpoints() }))
jest.mock('../../../context/AIContext', () => ({ useAI: () => ({ setSelectedInstructionId: jest.fn(), setSystemPrompt: jest.fn() }) }))
jest.mock('../../../context/ConversationContext', () => ({ useConversation: () => ({ resetConversation: jest.fn() }) }))
jest.mock('../../../hooks/queries/useCustomerAgents', () => ({ useCustomerAgents: jest.fn() }))
jest.mock('@genflowly/component-library', () => {
    const actual = jest.requireActual('@genflowly/component-library')
    return { ...actual, BlockEditor: jest.requireActual('../../utils/blockEditorSpy').default }
})
jest.mock('../../../components/common/InstructionPickerModal/InstructionPickerModal', () => function MockPicker(props: any) {
    if (!props.isOpen) return null
    return (
        <div role="dialog" aria-label={props.title}>
            <button data-testid="pick-gpa" onClick={() => props.onSelect({ id: 'INS-GPA', version: 2, name: 'General Purpose Assistant', instruction: 'x' })}>General Purpose Assistant</button>
        </div>
    )
})

const MINE = [
    part('PRT-CIT', 'Citations', { version: 4, text: 'Cite every claim.' }),
    part('PRT-DRAFT', 'Tone', { version: 0, text: '', draft: { baseVersion: 0, updatedAt: 'now' } }),
]
const SHARED = [part('PRT-OPT', 'Options risk rules', { role: 'VIEW', creatorId: 'C2', creatorName: 'alex', visibility: 'shared' })]
const LIBRARY = [
    part('PRT-LIB', "Cite or say you can't", { version: 3, role: 'VIEW', creatorId: 'C3', creatorName: 'jlee', visibility: 'public', text: 'Every claim ends with a source.' }),
    part('PRT-ASK', 'Ask before assuming', { version: 2, role: 'VIEW', creatorId: 'C4', creatorName: 'maria', visibility: 'public', text: 'Ask one clarifying question.' }),
]

beforeEach(() => {
    jest.clearAllMocks()
    seedStore()
    mockAuth()
    mockBreakpoints.mockReturnValue(desktop)
    ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [] } })
    jest.spyOn(partService, 'listParts').mockImplementation(async (_t, scope, page) => {
        if (scope === 'mine' && page?.cursor) return { parts: [part('PRT-MORE', 'Traits')], nextCursor: null }
        if (scope === 'mine') return { parts: MINE, nextCursor: 'next-1' }
        return { parts: scope === 'shared' ? SHARED : LIBRARY, nextCursor: null }
    })
    jest.spyOn(partService, 'searchParts').mockResolvedValue({ parts: [LIBRARY[0]] })
    jest.spyOn(partService, 'getPart').mockImplementation(async (_t, id) => [...MINE, ...SHARED, ...LIBRARY].find(p => p.id === id)!)
    jest.spyOn(partService, 'getPartFollowers').mockResolvedValue({ followers: [], hidden: 0, failed: [] })
    jest.spyOn(partService, 'getPartSharedUsers').mockResolvedValue([])
    jest.spyOn(instructionService, 'getInstructionUsage').mockResolvedValue({ usageCount: 0, conversations: [] })
    jest.spyOn(instructionService, 'getInstructionSharedUsers').mockResolvedValue([])
    jest.spyOn(versioningService, 'getDraft').mockResolvedValue({ publishedVersion: 2, draft: null })
    jest.spyOn(versioningService, 'saveDraft').mockImplementation(async (_t, _k, _id, req) => ({
        publishedVersion: 2, draft: { baseVersion: req.baseVersion, rev: (req.rev ?? 0) + 1, updatedAt: 'now' },
    }))
    jest.spyOn(versioningService, 'getVersionHistory').mockResolvedValue({ type: 'instructions', entityId: 'x', publishedVersion: 2, versions: [] })
})

const location = () => screen.getByTestId('location').textContent

describe('your parts and the ones shared with you', () => {
    test('Mine: each part with whose it is, who can use it and its version; a draft reads draft; more on request', async () => {
        renderAt('/instructions/parts')
        const list = await screen.findByTestId('parts-mine')
        expect(await within(list).findByTestId('part-row-PRT-CIT')).toHaveTextContent('Citationsyours · only you · v4Cite every claim.')
        expect(within(list).getByTestId('part-row-PRT-DRAFT')).toHaveTextContent('Toneyours · only you · draft')
        expect(within(list).queryByTestId('part-row-PRT-DRAFT-use')).not.toBeInTheDocument()
        expect(screen.getByTestId('parts-row-mine')).toHaveAttribute('aria-current', 'page')

        await userEvent.click(within(list).getByTestId('parts-show-more'))
        expect(await within(list).findByTestId('part-row-PRT-MORE')).toBeInTheDocument()
        expect(partService.listParts).toHaveBeenCalledWith('tok', 'mine', { cursor: 'next-1' })
        expect(within(list).queryByTestId('parts-show-more')).not.toBeInTheDocument()

        await userEvent.click(within(list).getByTestId('part-row-PRT-CIT-open'))
        expect(location()).toBe('/instructions/parts/PRT-CIT')
    })

    test('New part opens a blank part sheet', async () => {
        renderAt('/instructions/parts')
        await userEvent.click(await screen.findByTestId('parts-new-part'))
        expect(location()).toBe('/instructions/parts/new')
        expect(await screen.findByTestId('part-sheet-title')).toHaveValue('')
    })

    test('Shared with me: by whom; Use in an instruction follows its latest version', async () => {
        renderAt('/instructions/parts?scope=shared')
        const list = await screen.findByTestId('parts-shared')
        expect(await within(list).findByTestId('part-row-PRT-OPT')).toHaveTextContent('by alex · shared · v1')
        await userEvent.click(within(list).getByTestId('part-row-PRT-OPT-use'))
        await userEvent.click(screen.getByTestId('pick-gpa'))
        await waitFor(() => expect(sheetBlocks()).toEqual([
            { type: 'text', text: GPA.instruction },
            { type: 'part', partId: 'PRT-OPT', version: null },
        ]))
        await waitFor(() => expect(location()).toBe('/instructions/INS-GPA'))
    })
})

describe('the Library', () => {
    test('every public part with its author; searching asks the server', async () => {
        renderAt('/instructions/parts/library')
        const list = await screen.findByTestId('parts-library')
        expect(await within(list).findByTestId('part-row-PRT-LIB')).toHaveTextContent("Cite or say you can'tby jlee · in the Library · v3")
        expect(within(list).getByTestId('part-row-PRT-ASK')).toBeInTheDocument()
        expect(screen.getByTestId('parts-row-library')).toHaveAttribute('aria-current', 'page')
        expect(screen.queryByTestId('parts-library-adding-to')).not.toBeInTheDocument()

        await userEvent.type(screen.getByTestId('library-search'), 'cite')
        await waitFor(() => expect(within(list).queryByTestId('part-row-PRT-ASK')).not.toBeInTheDocument())
        expect(partService.searchParts).toHaveBeenCalledWith('tok', 'cite', 'library', 50)
    })

    test('a search by keyword shows what it found and what a key adds', async () => {
        ;(partService.searchParts as jest.Mock).mockResolvedValue({ parts: [LIBRARY[0]], notice: 'SEARCH_KEYWORD_ONLY' })
        renderAt('/instructions/parts/library')
        const list = await screen.findByTestId('parts-library')
        expect(within(list).queryByTestId('search-notice')).not.toBeInTheDocument()
        await userEvent.type(screen.getByTestId('library-search'), 'cite')
        expect(await within(list).findByTestId('search-notice')).toHaveTextContent('Results by keyword. Add an embedding key for meaning-based search.')
        expect(within(list).getByTestId('part-row-PRT-LIB')).toBeInTheDocument()
    })

    test('an account whose search isn\'t set up filters the Library on the page', async () => {
        ;(partService.searchParts as jest.Mock).mockRejectedValue(new ServerMessageError('Not set up', 409, 'SEARCH_NOT_CONFIGURED'))
        renderAt('/instructions/parts/library')
        const list = await screen.findByTestId('parts-library')
        await within(list).findByTestId('part-row-PRT-LIB')
        await userEvent.type(screen.getByTestId('library-search'), 'clarifying')
        await waitFor(() => expect(within(list).queryByTestId('part-row-PRT-LIB')).not.toBeInTheDocument())
        expect(within(list).getByTestId('part-row-PRT-ASK')).toBeInTheDocument()
        expect(list).not.toHaveTextContent("Couldn't load the parts.")
    })

    test('Use in an instruction lands the part pinned to the version shown', async () => {
        renderAt('/instructions/parts/library')
        await userEvent.click(await screen.findByTestId('part-row-PRT-LIB-use'))
        expect(screen.getByRole('dialog', { name: 'Choose an instruction' })).toBeInTheDocument()
        await userEvent.click(screen.getByTestId('pick-gpa'))
        await waitFor(() => expect(sheetBlocks()).toEqual([
            { type: 'text', text: GPA.instruction },
            { type: 'part', partId: 'PRT-LIB', version: 3 },
        ]))
        await waitFor(() => expect(location()).toBe('/instructions/INS-GPA'))
    })

    test('arriving from a sheet, Add to this instruction goes back to it with the part', async () => {
        const { unmount } = renderAt('/instructions/parts/library?addTo=INS-GPA')
        expect(await screen.findByTestId('parts-library-adding-to')).toHaveTextContent('Pick a part to add to General Purpose Assistant.')
        await userEvent.click(await screen.findByTestId('part-row-PRT-ASK-add'))
        await waitFor(() => expect(sheetBlocks()).toEqual([
            { type: 'text', text: GPA.instruction },
            { type: 'part', partId: 'PRT-ASK', version: 2 },
        ]))
        unmount()

        renderAt('/instructions/parts/library?addTo=new')
        expect(await screen.findByTestId('parts-library-adding-to')).toHaveTextContent('Pick a part to add to New instruction.')
        await userEvent.click(await screen.findByTestId('part-row-PRT-ASK-add'))
        await waitFor(() => expect(sheetBlocks()).toEqual([{ type: 'part', partId: 'PRT-ASK', version: 2 }]))
    })
})
