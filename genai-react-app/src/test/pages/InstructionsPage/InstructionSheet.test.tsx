import React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import * as instructionService from '../../../services/instructionService'
import * as moderationService from '../../../services/moderationService'
import * as partService from '../../../services/partService'
import * as versioningService from '../../../services/versioningService'
import { VersioningError } from '../../../services/versioningService'
import { useCustomerAgents } from '../../../hooks/queries/useCustomerAgents'
import { upsertInstruction } from '../../../stores/instructionsStore'
import { ServerMessageError, serverMessageText } from '../../../utils/serverMessage'
import { InstructionResponse } from '../../../models/instruction.models'
import { sheetBlocks } from '../../utils/blockEditorSpy'
import { clearEditor, editorView, selectInEditor, typeInEditor } from '../../utils/codeMirror'
import { CITATIONS_TEXT, GPA, SHARED, VC, desktop, keepDrafts, mockAuth, mockRefresh, part, renderAt, seedStore } from './instructionsPageHarness'

jest.mock('../../../components/navbar/Navbar', () => () => <div data-testid="navbar" />)
jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }))

const mockShowToast = jest.fn()
jest.mock('../../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }))

const mockBreakpoints = jest.fn()
jest.mock('../../../hooks/useResponsiveBreakpoints', () => ({ useResponsiveBreakpoints: () => mockBreakpoints() }))
jest.mock('../../../context/AIContext', () => ({ useAI: () => ({ setSelectedInstructionId: jest.fn(), setSystemPrompt: jest.fn() }) }))
jest.mock('../../../context/ConversationContext', () => ({ useConversation: () => ({ resetConversation: jest.fn() }) }))
jest.mock('../../../hooks/queries/useCustomerAgents', () => ({ useCustomerAgents: jest.fn() }))

jest.mock('@genflowly/component-library', () => {
    const actual = jest.requireActual('@genflowly/component-library')
    return { ...actual, BlockEditor: jest.requireActual('../../utils/blockEditorSpy').default }
})

const CITATIONS = part('PRT-CIT', 'Citations', { version: 4, text: CITATIONS_TEXT })
const OUTPUT = part('PRT-OUT', 'Output format', { text: 'You respond in markdown.' })
const OPTIONS = part('PRT-OPT', 'Options risk rules', { role: 'VIEW', creatorId: 'C2', creatorName: 'alex', visibility: 'shared', text: 'Never size a position above 2%.' })
const CITE_LIB = part('PRT-LIB', "Cite or say you can't", { version: 3, role: 'VIEW', creatorId: 'C3', creatorName: 'jlee', visibility: 'public', text: 'Every claim ends with a source in brackets.' })
const TEMPLATE: InstructionResponse = {
    id: 'INS-TPL', version: 2, name: 'Helpful assistant', instruction: 'You are a helpful assistant.', role: 'VIEW',
    blocks: [{ type: 'text', text: 'You are a helpful assistant.' }, { type: 'part', partId: 'PRT-LIB', version: 3 }],
    parts: [{ partId: 'PRT-LIB', name: "Cite or say you can't", creatorName: 'jlee', visibility: 'public', role: 'VIEW', version: 3, renderedVersion: 3, latestVersion: 3, text: CITE_LIB.text }],
}

let draftSeq = 0

beforeEach(() => {
    jest.clearAllMocks()
    draftSeq = 0
    seedStore()
    mockAuth()
    mockBreakpoints.mockReturnValue(desktop)
    ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [] } })
    jest.spyOn(partService, 'listParts').mockImplementation(async (_t, scope) => ({
        parts: scope === 'mine' ? [CITATIONS, OUTPUT] : scope === 'shared' ? [OPTIONS] : [CITE_LIB],
        nextCursor: null,
    }))
    jest.spyOn(partService, 'searchParts').mockImplementation(async (_t, query, scope) => ({
        parts: scope === 'mine' ? [CITATIONS].filter(p => p.name.toLowerCase().includes(query)) : scope === 'library' ? [CITE_LIB] : [],
    }))
    jest.spyOn(partService, 'getPart').mockImplementation(async (_t, id) => [CITATIONS, OUTPUT, OPTIONS, CITE_LIB].find(p => p.id === id)!)
    jest.spyOn(partService, 'getPartVersion').mockImplementation(async (_t, id, version) => ({ ...CITATIONS, id, version, text: `Citations as of v${version}` }))
    jest.spyOn(partService, 'getPartFollowers').mockResolvedValue({ followers: [], hidden: 0, failed: [] })
    jest.spyOn(partService, 'getPartSharedUsers').mockResolvedValue([])
    jest.spyOn(partService, 'findCreatedPart').mockResolvedValue(null)
    jest.spyOn(partService, 'createPart').mockImplementation(async (_t, request) => part('PRT-NEW', request.name, { text: request.text }))
    jest.spyOn(instructionService, 'getInstructionUsage').mockResolvedValue({ usageCount: 0, conversations: [] })
    jest.spyOn(instructionService, 'getInstructionSharedUsers').mockResolvedValue([])
    jest.spyOn(instructionService, 'getInstructionTemplates').mockResolvedValue({ instructions: [TEMPLATE] })
    jest.spyOn(instructionService, 'createInstructionDraft').mockImplementation(async (_t, request) => {
        upsertInstruction({ id: 'INS-SEED', version: 0, name: request.name ?? '', instruction: '', role: 'OWNER', blocks: request.blocks, draft: { baseVersion: 0, updatedAt: 'now' } })
        return { id: 'INS-SEED' }
    })
    jest.spyOn(instructionService, 'getInstructionVersion').mockImplementation(async (_t, id, version) => ({
        ...VC, id, version, name: fakeName(), createdAt: new Date().toISOString(), blocks: sheetBlocks(), parts: [], usageCount: undefined,
    }))
    jest.spyOn(moderationService, 'getSharedItemOwner').mockResolvedValue({ ownerCustomerId: 'C9', ownerName: 'Maria', ownerUsername: 'maria' } as any)
    jest.spyOn(versioningService, 'getDraft').mockImplementation(async (_t, _type, id) => (
        id === 'INS-SEED'
            ? { publishedVersion: 0, draft: { baseVersion: 0, rev: 1, updatedAt: 'now' }, snapshot: null }
            : { publishedVersion: id === 'INS-VC' ? 4 : 1, draft: null }
    ))
    jest.spyOn(versioningService, 'saveDraft').mockImplementation(async (_t, _k, _id, req: any) => ({
        publishedVersion: req.baseVersion, draft: { baseVersion: req.baseVersion, rev: (req.rev ?? 0) + 1 + draftSeq++, updatedAt: 'now' },
    }))
    jest.spyOn(versioningService, 'commitDraft').mockResolvedValue({ version: 1 })
    jest.spyOn(versioningService, 'discardDraft').mockResolvedValue({ publishedVersion: 4, draft: null })
    jest.spyOn(versioningService, 'getVersionHistory').mockResolvedValue({ type: 'instructions', entityId: 'x', publishedVersion: 1, versions: [], draft: null })
})

let currentName = ''
const fakeName = () => currentName
const location = () => screen.getByTestId('location').textContent
const editor = () => editorView(screen.getByTestId('instruction-sheet-editor'))
// Text as the renderer reads it: line breaks at a box's edge don't reach the prompt.
const trimmed = (text: string) => expect.stringMatching(new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`))

const mineCount = () => within(screen.getByTestId('parts-card')).getByTestId('parts-row-mine')

describe('a new instruction, from empty to committed', () => {
    test('1 empty: a title placeholder, one line of placeholder text, the starters; nothing to commit yet', async () => {
        renderAt('/instructions/new')
        const title = await screen.findByTestId('instruction-sheet-title')
        expect(title).toHaveValue('')
        expect(title).toHaveAttribute('placeholder', 'Name this instruction')
        expect(screen.getByTestId('instruction-sheet-editor')).toHaveTextContent('Describe who the assistant is and how it should answer. Type / to add a part.')
        expect(screen.getByTestId('instruction-sheet-meta')).toHaveTextContent('Not committed yet · only you can see it')
        const starters = screen.getByTestId('instruction-sheet-starters')
        expect(within(starters).getAllByRole('button').map(b => b.textContent)).toEqual(['Add a part', 'Start from a template', 'Copy an instruction'])
        expect(screen.getByTestId('instruction-version')).toHaveTextContent('Draft · not committed yet')
        expect(screen.getByTestId('instruction-commit')).toBeDisabled()
        expect(screen.getByTestId('sub-bar-title')).toHaveTextContent('Instructions › New instruction')
        expect(screen.getByTestId('instruction-details-version')).toHaveTextContent('none yet')
        expect(instructionService.createInstructionDraft).not.toHaveBeenCalled()
    })

    test('2-7: typing makes the draft on its first save, / finds a part, Commit makes v1', async () => {
        renderAt('/instructions/new')
        currentName = 'Seed Pitch Reviewer'
        await userEvent.type(await screen.findByTestId('instruction-sheet-title'), 'Seed Pitch Reviewer')
        typeInEditor(editor(), 'You review seed-stage pitch decks.')

        // 2 typing: the first save makes the instruction, its draft holding what's written
        await waitFor(() => expect(instructionService.createInstructionDraft).toHaveBeenCalledTimes(1), { timeout: 3000 })
        expect(instructionService.createInstructionDraft).toHaveBeenCalledWith('tok', {
            name: 'Seed Pitch Reviewer', blocks: [{ type: 'text', text: 'You review seed-stage pitch decks.' }],
        })
        await waitFor(() => expect(location()).toBe('/instructions/INS-SEED'))
        expect(screen.getByTestId('instruction-sheet-title')).toHaveValue('Seed Pitch Reviewer')
        expect(screen.getByTestId('instruction-row-INS-SEED')).toHaveTextContent('Seed Pitch Reviewerdraft')
        expect(screen.getByTestId('sub-bar-title')).toHaveTextContent('Instructions › Seed Pitch Reviewer')
        expect(screen.getByTestId('instruction-draft-status')).toHaveTextContent('Draft saved')

        // 3 done typing: the foot counts words and offers Add a part
        expect(screen.getByTestId('instruction-sheet-words')).toHaveTextContent('5 words')
        expect(screen.getByTestId('instruction-sheet-foot')).toHaveTextContent('Type / to add a part')
        expect(screen.getByTestId('instruction-sheet-add-part')).toBeInTheDocument()

        // 4 search parts: / and the start of a name
        typeInEditor(editor(), '\n\n/cita')
        const picker = await screen.findByTestId('part-picker')
        await waitFor(() => expect(within(picker).getByTestId('part-picker-option-mine-PRT-CIT')).toBeInTheDocument(), { timeout: 2000 })
        expect(within(picker).getByTestId('part-picker-option-library-PRT-LIB')).toHaveTextContent('by jlee')
        expect(within(picker).getByTestId('part-picker-new')).toHaveTextContent('New part named “cita”')
        await waitFor(() => expect(partService.searchParts).toHaveBeenCalledWith('tok', 'cita', 'mine', 8))

        // 5 part added: at the /, following latest, briefly ringed; its text counts
        await userEvent.click(within(picker).getByTestId('part-picker-option-mine-PRT-CIT'))
        expect(screen.queryByTestId('part-picker')).not.toBeInTheDocument()
        expect(sheetBlocks()).toEqual([
            { type: 'text', text: trimmed('You review seed-stage pitch decks.') },
            { type: 'part', partId: 'PRT-CIT', version: null },
        ])
        const box = screen.getByTestId('part-box-1')
        expect(box).toHaveTextContent('Citations')
        expect(within(box).getByTestId('part-box-1-follow-latest')).toBeChecked()
        expect(within(box).getByTestId('part-box-1-text')).toHaveTextContent('You tie up or cite evidence')
        await waitFor(() => expect(screen.getByTestId('instruction-sheet-words')).toHaveTextContent('· 1 part'))

        // 6 commit: the strip, its hint, a message
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalled(), { timeout: 3000 })
        await userEvent.click(screen.getByTestId('instruction-commit'))
        expect(screen.getByTestId('instruction-commit-panel')).toHaveTextContent('Commit makes your draft v1, ready for chats.')
        await userEvent.type(screen.getByTestId('instruction-commit-message'), 'First version')
        await userEvent.click(screen.getByTestId('instruction-commit-confirm'))

        // 7 committed: v1, Use in a new chat, Usage and Versions in the dock, the toast
        await waitFor(() => expect(screen.getByTestId('instruction-version')).toHaveTextContent('v1'))
        expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-SEED', expect.objectContaining({ message: 'First version' }))
        expect(mockShowToast).toHaveBeenCalledWith('Committed as v1')
        expect(screen.getByTestId('instruction-use-in-chat')).toBeInTheDocument()
        expect(screen.getByTestId('instruction-usage')).toBeInTheDocument()
        expect(screen.getByTestId('instruction-sheet-meta')).toHaveTextContent('v1 · committed just now · created by nkrt')
    }, 20000)
})

test('a new instruction emptied after its first save stays, and is saved again; left empty, it goes (UA-861)', async () => {
    keepDrafts()
    const saves = () => (versioningService.saveDraft as jest.Mock).mock.calls.map(([, , id, req]) => [id, req.snapshot])
    renderAt('/instructions/new')
    await screen.findByTestId('instruction-sheet-title')
    typeInEditor(editor(), 'You review decks.')
    await waitFor(() => expect(location()).toBe('/instructions/INS-SEED'), { timeout: 3000 })

    clearEditor(editor())
    await waitFor(() => expect(saves()).toContainEqual(['INS-SEED', { name: '', blocks: [] }]), { timeout: 3000 })
    expect(versioningService.discardDraft).not.toHaveBeenCalled()
    expect(screen.getByTestId('instruction-commit')).toBeDisabled()

    typeInEditor(editor(), 'You grade decks.')
    await waitFor(() => expect(saves()).toContainEqual(['INS-SEED', { name: '', blocks: [{ type: 'text', text: 'You grade decks.' }] }]), { timeout: 3000 })
    expect(versioningService.discardDraft).not.toHaveBeenCalled()

    clearEditor(editor())
    await userEvent.click(screen.getByTestId('instruction-row-INS-VC'))
    await waitFor(() => expect(versioningService.discardDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-SEED', expect.any(Number)))
    await waitFor(() => expect(screen.queryByTestId('instruction-row-INS-SEED')).not.toBeInTheDocument())
    expect(location()).toBe('/instructions/INS-VC')
}, 15000)

describe('a new instruction whose first save lost its answer (UA-851)', () => {
    const lost = () => new ServerMessageError(serverMessageText({ code: 'ANSWER_LOST' }), 502, 'ANSWER_LOST')
    const draftOf = (id: string, name: string, version = 0): InstructionResponse => ({
        id, version, name, instruction: 'You review decks.', role: 'OWNER', blocks: [{ type: 'text', text: 'You review decks.' }], draft: { baseVersion: 0, updatedAt: 'now' },
    })
    const write = async () => {
        renderAt('/instructions/new')
        await userEvent.type(await screen.findByTestId('instruction-sheet-title'), 'Seed')
        typeInEditor(editor(), 'You review decks.')
        await waitFor(() => expect(instructionService.createInstructionDraft).toHaveBeenCalledTimes(1), { timeout: 3000 })
    }

    test('it was made: the page finds it among the instructions, not one that was there before or differs, and opens it', async () => {
        ;(instructionService.createInstructionDraft as jest.Mock).mockImplementationOnce(async () => { throw lost() })
        const listed = jest.spyOn(instructionService, 'getCustomerInstructions').mockResolvedValue({
            instructions: [{ ...draftOf('INS-VC', 'Seed') }, draftOf('INS-V1', 'Seed', 1), draftOf('INS-OTHER', 'Seeds'), draftOf('INS-SEED', 'Seed')],
        })
        await write()
        expect(await screen.findByTestId('instruction-not-made')).toHaveTextContent("This isn't saved yet. What you typed is still here.Try again")
        await waitFor(() => expect(location()).toBe('/instructions/INS-SEED'), { timeout: 5000 })
        expect(screen.getByTestId('instruction-row-INS-SEED')).toHaveTextContent('Seed')
        expect(screen.queryByTestId('instruction-not-made')).not.toBeInTheDocument()
        expect(listed).toHaveBeenCalledTimes(1)
        expect(instructionService.createInstructionDraft).toHaveBeenCalledTimes(1)
    }, 15000)

    test('it was not: Try again makes it, with what was typed meanwhile', async () => {
        ;(instructionService.createInstructionDraft as jest.Mock).mockImplementationOnce(async () => { throw lost() })
        jest.spyOn(instructionService, 'getCustomerInstructions').mockResolvedValue({ instructions: [VC] })
        await write()
        typeInEditor(editor(), ' Be brief.')
        await waitFor(() => expect(instructionService.getCustomerInstructions).toHaveBeenCalled(), { timeout: 5000 })
        await new Promise(resolve => setTimeout(resolve, 1200))
        expect(instructionService.createInstructionDraft).toHaveBeenCalledTimes(1)
        expect(sheetBlocks()).toEqual([{ type: 'text', text: 'You review decks. Be brief.' }])

        await userEvent.click(within(screen.getByTestId('instruction-not-made')).getByRole('button', { name: 'Try again' }))
        await waitFor(() => expect(location()).toBe('/instructions/INS-SEED'))
        expect(instructionService.createInstructionDraft).toHaveBeenLastCalledWith('tok', { name: 'Seed', blocks: [{ type: 'text', text: 'You review decks. Be brief.' }] })
    }, 15000)
})

describe('parts on the sheet', () => {
    test('Add a part places a Library part pinned to the version adopted, with Update to latest one click away', async () => {
        renderAt('/instructions/INS-GPA')
        await userEvent.click(await screen.findByTestId('instruction-sheet-add-part'))
        const picker = await screen.findByTestId('part-picker')
        expect(within(picker).getByTestId('part-picker-group-mine')).toHaveTextContent('Citations')
        expect(within(picker).getByTestId('part-picker-group-shared')).toHaveTextContent('by alex')
        await userEvent.click(within(picker).getByTestId('part-picker-option-library-PRT-LIB'))

        expect(sheetBlocks()[1]).toEqual({ type: 'part', partId: 'PRT-LIB', version: 3 })
        const box = screen.getByTestId('part-box-1')
        expect(within(box).getByTestId('part-box-1-owner')).toHaveTextContent('by jlee · public')
        expect(within(box).getByTestId('part-box-1-pinned-note')).toHaveTextContent('Pinned to v3')
        await userEvent.click(within(box).getByTestId('part-box-1-pinned-note-update'))
        expect(sheetBlocks()[1]).toEqual({ type: 'part', partId: 'PRT-LIB', version: null })
    })

    test('a part shared by name follows latest; picking one already there rings it instead', async () => {
        renderAt('/instructions/INS-VC')
        await userEvent.click(await screen.findByTestId('instruction-sheet-add-part'))
        await userEvent.click(within(await screen.findByTestId('part-picker')).getByTestId('part-picker-option-shared-PRT-OPT'))
        expect(sheetBlocks()[2]).toEqual({ type: 'part', partId: 'PRT-OPT', version: null })

        await userEvent.click(screen.getByTestId('instruction-sheet-add-part'))
        await userEvent.click(within(await screen.findByTestId('part-picker')).getByTestId('part-picker-option-mine-PRT-CIT'))
        expect(sheetBlocks().filter(b => b.type === 'part')).toHaveLength(2)
    })

    test('pin, follow, Update to latest, and Remove keeps the text', async () => {
        renderAt('/instructions/INS-VC')
        const box = await screen.findByTestId('part-box-1')
        await userEvent.click(within(box).getByTestId('part-box-1-pin-version'))
        expect(sheetBlocks()[1]).toEqual({ type: 'part', partId: 'PRT-CIT', version: 4 })
        fireEvent.change(within(screen.getByTestId('part-box-1')).getByTestId('part-box-1-version-input'), { target: { value: '2' } })
        await waitFor(() => expect(sheetBlocks()[1]).toEqual({ type: 'part', partId: 'PRT-CIT', version: 2 }))
        await waitFor(() => expect(screen.getByTestId('part-box-1-text')).toHaveTextContent('Citations as of v2'))
        expect(partService.getPartVersion).toHaveBeenCalledWith('tok', 'PRT-CIT', 2)

        await userEvent.click(screen.getByTestId('part-box-1-menu'))
        await userEvent.click(await screen.findByTestId('part-box-1-update'))
        expect(sheetBlocks()[1]).toEqual({ type: 'part', partId: 'PRT-CIT', version: null })

        await userEvent.click(screen.getByTestId('part-box-1-menu'))
        await userEvent.click(await screen.findByTestId('part-box-1-remove'))
        expect(sheetBlocks()).toEqual([{ type: 'text', text: trimmed(`Your profession -\n1. You are a VC.\n\n${CITATIONS_TEXT}`) }])
        expect(screen.queryByTestId('part-box-1')).not.toBeInTheDocument()
    })

    test('the part name opens its page', async () => {
        renderAt('/instructions/INS-VC')
        await userEvent.click(await screen.findByTestId('part-box-1-name'))
        expect(location()).toBe('/instructions/parts/PRT-CIT')
    })

    test('New part: a box named after the search, Commit waits for its text, leaving the box makes the part', async () => {
        renderAt('/instructions/INS-GPA')
        await screen.findByTestId('instruction-sheet-editor')
        await waitFor(() => expect(mineCount()).toHaveTextContent('Mine2'))
        typeInEditor(editor(), ' /tone')
        const picker = await screen.findByTestId('part-picker')
        await userEvent.click(within(picker).getByTestId('part-picker-new'))
        expect(sheetBlocks()[1]).toEqual({ type: 'newpart', name: 'tone', text: '' })
        expect(screen.getByTestId('part-box-1-name-input')).toHaveValue('tone')
        expect(screen.getByTestId('instruction-sheet-new-part-empty')).toHaveTextContent('Give the new part a name and some text before you commit.')
        expect(screen.getByTestId('instruction-commit')).toBeDisabled()

        await userEvent.type(screen.getByTestId('part-box-1-text-input'), 'Be brief and warm.')
        expect(screen.queryByTestId('instruction-sheet-new-part-empty')).not.toBeInTheDocument()
        await userEvent.click(screen.getByTestId('instruction-sheet-title'))
        await waitFor(() => expect(partService.createPart).toHaveBeenCalledWith('tok', { name: 'tone', text: 'Be brief and warm.' }))
        await waitFor(() => expect(sheetBlocks()[1]).toEqual({ type: 'part', partId: 'PRT-NEW', version: null }))
        expect(screen.getByTestId('part-box-1-owner')).toHaveTextContent('yours')
        expect(partService.createPart).toHaveBeenCalledTimes(1)
        expect(mineCount()).toHaveTextContent('Mine3')
    })

    test('New part whose answer never came: leaving the box again finds the part, or makes none, as the commit does', async () => {
        ;(partService.createPart as jest.Mock).mockRejectedValueOnce(new ServerMessageError(serverMessageText({ code: 'ANSWER_LOST' }), 502, 'ANSWER_LOST'))
        renderAt('/instructions/INS-GPA')
        await screen.findByTestId('instruction-sheet-editor')
        await waitFor(() => expect(mineCount()).toHaveTextContent('Mine2'))
        typeInEditor(editor(), ' /tone')
        await userEvent.click(within(await screen.findByTestId('part-picker')).getByTestId('part-picker-new'))
        const leaveBox = async () => {
            await userEvent.click(screen.getByTestId('part-box-1-text-input'))
            await userEvent.click(screen.getByTestId('instruction-sheet-title'))
        }
        await userEvent.type(screen.getByTestId('part-box-1-text-input'), 'Be brief.')
        await userEvent.click(screen.getByTestId('instruction-sheet-title'))
        await waitFor(() => expect(partService.createPart).toHaveBeenCalledTimes(1))
        ;(partService.findCreatedPart as jest.Mock).mockResolvedValueOnce(null)
        await leaveBox()
        await waitFor(() => expect(partService.findCreatedPart).toHaveBeenCalledTimes(1))
        expect(partService.findCreatedPart).toHaveBeenCalledWith('tok', { name: 'tone', text: 'Be brief.' }, new Set(['PRT-CIT', 'PRT-OUT', 'PRT-OPT', 'PRT-LIB']), false)
        expect(sheetBlocks()[1]).toEqual({ type: 'newpart', name: 'tone', text: 'Be brief.' })

        ;(partService.findCreatedPart as jest.Mock).mockResolvedValueOnce(part('PRT-NEW', 'tone', { text: 'Be brief.' }))
        await leaveBox()
        await waitFor(() => expect(sheetBlocks()[1]).toEqual({ type: 'part', partId: 'PRT-NEW', version: null }))
        expect(partService.createPart).toHaveBeenCalledTimes(1)
    })

    describe('a New part box that is typed in after it was left (UA-861)', () => {
        const LOST = () => new ServerMessageError(serverMessageText({ code: 'ANSWER_LOST' }), 502, 'ANSWER_LOST')
        const boxText = () => screen.getByTestId('part-box-1-text-input')
        const leave = () => userEvent.click(screen.getByTestId('instruction-sheet-title'))
        const typeAndLeave = async (text: string) => {
            await userEvent.type(boxText(), text)
            await leave()
            // The box says that it was left a moment later.
            await act(() => new Promise<void>(resolve => { setTimeout(resolve) }))
        }
        const openBox = async () => {
            renderAt('/instructions/INS-GPA')
            await screen.findByTestId('instruction-sheet-editor')
            await waitFor(() => expect(mineCount()).toHaveTextContent('Mine2'))
            typeInEditor(editor(), ' /tone')
            await userEvent.click(within(await screen.findByTestId('part-picker')).getByTestId('part-picker-new'))
        }
        const placed = () => waitFor(() => expect(sheetBlocks()[1]).toEqual({ type: 'part', partId: 'PRT-NEW', version: null }))
        const partSaves = () => (versioningService.saveDraft as jest.Mock).mock.calls.filter(([, kind]) => kind === 'parts').map(([, , id, req]) => [id, req.baseVersion, req.snapshot])

        test('its first save was lost but made the part: that part gets the newer text, and no second one is made', async () => {
            ;(partService.createPart as jest.Mock).mockRejectedValueOnce(LOST())
            ;(partService.findCreatedPart as jest.Mock).mockResolvedValue(part('PRT-NEW', 'tone', { version: 1, text: 'Be brief.' }))
            ;(versioningService.commitDraft as jest.Mock).mockResolvedValue({ version: 2 })
            await openBox()
            await typeAndLeave('Be brief.')
            await waitFor(() => expect(mockShowToast).toHaveBeenCalled())
            await typeAndLeave(' And warm.')
            await placed()
            expect(partService.findCreatedPart).toHaveBeenCalledWith('tok', { name: 'tone', text: 'Be brief.' }, expect.anything(), false)
            expect(partService.createPart).toHaveBeenCalledTimes(1)
            expect(partSaves()).toEqual([['PRT-NEW', 1, { name: 'tone', text: 'Be brief. And warm.' }]])
            expect(versioningService.commitDraft).toHaveBeenCalledTimes(1)
            expect(screen.getByTestId('part-box-1-text')).toHaveTextContent('Be brief. And warm.')
        }, 15000)

        test('typed in and left again while the first save is on its way: one part, with the newer text', async () => {
            let made = () => { }
            ;(partService.createPart as jest.Mock).mockImplementationOnce((_t, request) => new Promise(resolve => {
                made = () => resolve(part('PRT-NEW', request.name, { version: 1, text: request.text }))
            }))
            ;(versioningService.commitDraft as jest.Mock).mockResolvedValue({ version: 2 })
            await openBox()
            await typeAndLeave('Be brief.')
            await waitFor(() => expect(partService.createPart).toHaveBeenCalledTimes(1))
            await typeAndLeave(' And warm.')
            await act(async () => { made() })
            await placed()
            expect(partService.createPart).toHaveBeenCalledTimes(1)
            expect(partService.findCreatedPart).not.toHaveBeenCalled()
            expect(partSaves()).toEqual([['PRT-NEW', 1, { name: 'tone', text: 'Be brief. And warm.' }]])
        }, 15000)

        test('still typed in when the answer comes: the box stays as it is, until it is left', async () => {
            let made = () => { }
            ;(partService.createPart as jest.Mock).mockImplementationOnce((_t, request) => new Promise(resolve => {
                made = () => resolve(part('PRT-NEW', request.name, { version: 1, text: request.text }))
            }))
            ;(versioningService.commitDraft as jest.Mock).mockResolvedValue({ version: 2 })
            await openBox()
            await typeAndLeave('Be brief.')
            await waitFor(() => expect(partService.createPart).toHaveBeenCalledTimes(1))
            await userEvent.type(boxText(), ' And')
            await act(async () => { made() })
            expect(sheetBlocks()[1]).toEqual({ type: 'newpart', name: 'tone', text: 'Be brief. And' })
            expect(partSaves()).toEqual([])
            await typeAndLeave(' warm.')
            await placed()
            expect(partService.createPart).toHaveBeenCalledTimes(1)
            expect(partSaves()).toEqual([['PRT-NEW', 1, { name: 'tone', text: 'Be brief. And warm.' }]])
        }, 15000)

        test('refused for a reason: nothing was made, so leaving it again sends what it holds now', async () => {
            ;(partService.createPart as jest.Mock).mockRejectedValueOnce(new ServerMessageError('Too long.', 400, 'PART_TEXT_TOO_LONG'))
            await openBox()
            await typeAndLeave('Be brief.')
            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Too long.'))
            await typeAndLeave(' And warm.')
            await placed()
            expect(partService.createPart).toHaveBeenLastCalledWith('tok', { name: 'tone', text: 'Be brief. And warm.' })
            expect(partService.findCreatedPart).not.toHaveBeenCalled()
        }, 15000)

        test('the newer text could not be saved: it stays in the box, and leaving it again saves it into the same part', async () => {
            ;(partService.createPart as jest.Mock).mockRejectedValueOnce(LOST())
            ;(partService.findCreatedPart as jest.Mock).mockResolvedValue(part('PRT-NEW', 'tone', { version: 1, text: 'Be brief.' }))
            await openBox()
            await typeAndLeave('Be brief.')
            await waitFor(() => expect(mockShowToast).toHaveBeenCalled())
            const save = (versioningService.saveDraft as jest.Mock).getMockImplementation()!
            ;(versioningService.saveDraft as jest.Mock).mockImplementation(async (...args) => {
                if (args[1] === 'parts') throw new VersioningError('No.', 500)
                return save(...args)
            })
            await typeAndLeave(' And warm.')
            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('No.'))
            expect(sheetBlocks()[1]).toEqual({ type: 'newpart', name: 'tone', text: 'Be brief. And warm.' })
            ;(versioningService.saveDraft as jest.Mock).mockImplementation(save)
            ;(versioningService.commitDraft as jest.Mock).mockResolvedValue({ version: 2 })
            await userEvent.click(boxText())
            await leave()
            await placed()
            expect(partService.createPart).toHaveBeenCalledTimes(1)
            expect(partService.findCreatedPart).toHaveBeenCalledTimes(1)
        }, 15000)
    })

    test('Make this a part: the selection becomes a part named after its first line, ready to rename', async () => {
        renderAt('/instructions/INS-GPA')
        await screen.findByTestId('instruction-sheet-editor')
        await waitFor(() => expect(mineCount()).toHaveTextContent('Mine2'))
        const view = editor()
        act(() => view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: 'Intro.\n\nYour thought process -\n1. Look at anecdotes.' },
            userEvent: 'input.type',
        }))
        selectInEditor(view, 'Your thought process -\n1. Look at anecdotes.')
        await userEvent.click(await screen.findByTestId('instruction-sheet-make-part'))

        await waitFor(() => expect(partService.createPart).toHaveBeenCalledWith('tok', {
            name: 'Your thought process', text: 'Your thought process -\n1. Look at anecdotes.', fromInstructionId: 'INS-GPA',
        }))
        await waitFor(() => expect(sheetBlocks()).toEqual([
            { type: 'text', text: trimmed('Intro.') },
            { type: 'part', partId: 'PRT-NEW', version: null },
        ]))
        expect(mockShowToast).toHaveBeenCalledWith('Your thought process is now a part. Use it in another instruction with Add a part.')
        // The lists come from an index that lags the write: the count moves without asking again.
        expect(mineCount()).toHaveTextContent('Mine3')
        expect((partService.listParts as jest.Mock).mock.calls.filter(([, scope]) => scope === 'mine')).toHaveLength(1)
        const name = screen.getByTestId('part-box-1-name-input')
        expect(name).toHaveValue('Your thought process')
        await userEvent.clear(name)
        await userEvent.type(name, 'Thought process{enter}')
        await waitFor(() => expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'parts', 'PRT-NEW', expect.anything()))
        expect(versioningService.saveDraft).toHaveBeenCalledWith('tok', 'parts', 'PRT-NEW', {
            baseVersion: 1, rev: null, snapshot: { name: 'Thought process', text: 'Your thought process -\n1. Look at anecdotes.' },
        })
        await waitFor(() => expect(screen.getByTestId('part-box-1-name')).toHaveTextContent('Thought process'))
    })

    test.each([
        ['this rename, from a try that lost its answer: committed', 'Anecdotes', true],
        ['something else: refused', 'Their name', false],
    ])('a rename that finds a draft in its way, holding %s', async (_what, heldName, committed) => {
        renderAt('/instructions/INS-GPA')
        await screen.findByTestId('instruction-sheet-editor')
        const view = editor()
        const passage = 'Your thought process -\n1. Look at anecdotes.'
        act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: `Intro.\n\n${passage}` }, userEvent: 'input.type' }))
        selectInEditor(view, passage)
        await userEvent.click(await screen.findByTestId('instruction-sheet-make-part'))
        const name = await screen.findByTestId('part-box-1-name-input')
        await waitFor(() => expect(sheetBlocks()).toContainEqual({ type: 'part', partId: 'PRT-NEW', version: null }))

        ;(versioningService.saveDraft as jest.Mock).mockImplementation(async (_t, kind) => {
            if (kind === 'parts') throw new VersioningError('Your draft was saved somewhere else since you opened it. Reload to see it.', 409, 'VERSION_DRAFT_CHANGED')
            return { publishedVersion: 0, draft: { baseVersion: 0, rev: 2, updatedAt: 'now' } }
        })
        ;(versioningService.getDraft as jest.Mock).mockImplementation(async (_t, kind) => (kind === 'parts'
            ? { publishedVersion: 1, draft: { baseVersion: 1, rev: 1, updatedAt: 'now' }, snapshot: { text: passage, name: heldName } }
            : { publishedVersion: 1, draft: null }))
        await userEvent.clear(name)
        await userEvent.type(name, 'Anecdotes{enter}')

        if (committed) {
            await waitFor(() => expect(screen.getByTestId('part-box-1-name')).toHaveTextContent('Anecdotes'))
            expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'parts', 'PRT-NEW', { rev: 1 })
        } else {
            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("Couldn't rename the part."))
            expect(versioningService.commitDraft).not.toHaveBeenCalled()
        }
    })

    test('a search the account can\'t run filters the lists already loaded, with no error', async () => {
        ;(partService.searchParts as jest.Mock).mockRejectedValue(new ServerMessageError('Search is not set up', 409, 'SEARCH_NOT_CONFIGURED'))
        renderAt('/instructions/INS-GPA')
        await userEvent.click(await screen.findByTestId('instruction-sheet-add-part'))
        const picker = await screen.findByTestId('part-picker')
        await waitFor(() => expect(within(picker).getByTestId('part-picker-option-mine-PRT-OUT')).toBeInTheDocument())
        await userEvent.type(within(picker).getByRole('combobox'), 'markdown')
        await waitFor(() => expect(partService.searchParts).toHaveBeenCalled())
        await waitFor(() => expect(within(picker).queryByTestId('part-picker-option-mine-PRT-CIT')).not.toBeInTheDocument())
        expect(within(picker).getByTestId('part-picker-option-mine-PRT-OUT')).toBeInTheDocument()
        expect(picker).not.toHaveTextContent("Couldn't load the parts.")
    })

    test('a part sent from the Library lands at the end, pinned as asked', async () => {
        renderAt('/instructions/INS-GPA?addPart=PRT-LIB&pin=3')
        await waitFor(() => expect(sheetBlocks()).toEqual([
            { type: 'text', text: GPA.instruction },
            { type: 'part', partId: 'PRT-LIB', version: 3 },
        ]))
        await waitFor(() => expect(location()).toBe('/instructions/INS-GPA'))
    })

    test('Browse the whole library opens it, saying which instruction to add to', async () => {
        renderAt('/instructions/INS-GPA')
        await userEvent.click(await screen.findByTestId('instruction-sheet-add-part'))
        await userEvent.click(within(await screen.findByTestId('part-picker')).getByTestId('part-picker-browse'))
        expect(location()).toBe('/instructions/parts/library?addTo=INS-GPA')
    })
})

describe('starters', () => {
    test('Start from a template copies its blocks and name', async () => {
        renderAt('/instructions/new')
        await userEvent.click(await screen.findByTestId('instruction-sheet-starter-template'))
        const menu = await screen.findByTestId('template-picker')
        await userEvent.click(await within(menu).findByTestId('template-picker-option-library-INS-TPL'))
        expect(screen.getByTestId('instruction-sheet-title')).toHaveValue('Helpful assistant')
        expect(sheetBlocks()).toEqual(TEMPLATE.blocks)
        expect(screen.getByTestId('part-box-1')).toHaveTextContent("Cite or say you can't")
        await waitFor(() => expect(instructionService.createInstructionDraft).toHaveBeenCalledWith('tok', { name: 'Helpful assistant', blocks: TEMPLATE.blocks }), { timeout: 3000 })
    })

    test('Copy an instruction lists your own and copies one', async () => {
        renderAt('/instructions/new')
        await userEvent.click(await screen.findByTestId('instruction-sheet-starter-copy'))
        const menu = await screen.findByTestId('copy-picker')
        expect(within(menu).queryByTestId(`copy-picker-option-mine-${SHARED.id}`)).not.toBeInTheDocument()
        await userEvent.click(within(menu).getByTestId('copy-picker-option-mine-INS-VC'))
        expect(screen.getByTestId('instruction-sheet-title')).toHaveValue(VC.name)
        expect(sheetBlocks()).toEqual(VC.blocks)
    })

    test('the empty sheet\'s Add a part opens the picker', async () => {
        renderAt('/instructions/new')
        await userEvent.click(await screen.findByTestId('instruction-sheet-starter-part'))
        expect(await screen.findByTestId('part-picker')).toBeInTheDocument()
    })
})

describe('commits the server answers', () => {
    const editVc = async () => {
        renderAt('/instructions/INS-VC')
        await screen.findByTestId('instruction-sheet-editor')
        typeInEditor(editor(), ' Be brief.', { after: 'You are a VC.' })
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalled(), { timeout: 3000 })
    }
    const commitNow = async () => {
        await userEvent.click(screen.getByTestId('instruction-commit'))
        await userEvent.click(screen.getByTestId('instruction-commit-confirm'))
    }

    test('a draft behind only by automatic versions is rebaseable: no notice, and Commit goes ahead', async () => {
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 4, rebaseable: true,
            draft: { baseVersion: 3, rev: 5, updatedAt: 'now' },
            snapshot: { name: VC.name, blocks: [{ type: 'text', text: 'Your profession -\n1. You are a VC. Short.' }, VC.blocks![1]] },
        })
        ;(versioningService.commitDraft as jest.Mock).mockResolvedValue({ version: 5 })
        renderAt('/instructions/INS-VC')
        await waitFor(() => expect(editor().state.doc.toString()).toContain('Your profession -\n1. You are a VC. Short.'))
        expect(screen.queryByTestId('instruction-stale')).not.toBeInTheDocument()
        expect(screen.getByTestId('instruction-commit')).toBeEnabled()
        await commitNow()
        await waitFor(() => expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-VC', { rev: 5 }))
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Committed as v5'))
    })

    test('any other gap keeps the notice, and Commit waits', async () => {
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 4,
            draft: { baseVersion: 3, rev: 5, updatedAt: 'now' },
            snapshot: { name: VC.name, blocks: [{ type: 'text', text: 'Old draft' }] },
        })
        renderAt('/instructions/INS-VC')
        const stale = await screen.findByTestId('instruction-stale')
        expect(stale).toHaveTextContent('v3')
        expect(screen.getByTestId('instruction-commit')).toBeDisabled()
        expect(screen.getByTestId('instruction-version')).toHaveTextContent('Draft · changes since v3')

        await userEvent.click(within(stale).getByRole('button', { name: 'Discard draft' }))
        expect(screen.getByTestId('instruction-confirm')).toHaveTextContent('Discard your draft? Its changes are lost.')
        expect(screen.getByTestId('instruction-confirm-confirm')).toHaveTextContent('Discard')
        await userEvent.click(screen.getByTestId('instruction-confirm-confirm'))
        await waitFor(() => expect(versioningService.discardDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-VC', 5))
        await waitFor(() => expect(screen.queryByTestId('instruction-confirm')).not.toBeInTheDocument())
    })

    test('Discard after the draft was saved somewhere else opens that one, says so and keeps the instruction (UA-861)', async () => {
        const changed = () => new VersioningError('Saved somewhere else.', 409, 'VERSION_DRAFT_CHANGED')
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 0, draft: { baseVersion: 0, rev: 1, updatedAt: 'now' }, snapshot: { name: 'Seed', blocks: [{ type: 'text', text: 'First' }] },
        })
        upsertInstruction({ id: 'INS-SEED', version: 0, name: 'Seed', instruction: 'First', role: 'OWNER', draft: { baseVersion: 0, updatedAt: 'now' } })
        renderAt('/instructions/INS-SEED')
        await waitFor(() => expect(editor().state.doc.toString()).toBe('First'))
        ;(versioningService.saveDraft as jest.Mock).mockRejectedValue(changed())
        ;(versioningService.discardDraft as jest.Mock).mockRejectedValue(changed())
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 0, draft: { baseVersion: 0, rev: 9, updatedAt: 'now' }, snapshot: { name: 'Seed', blocks: [{ type: 'text', text: 'Theirs' }] },
        })
        typeInEditor(editor(), ' and mine')
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalled(), { timeout: 3000 })
        await userEvent.click(screen.getByTestId('instruction-more'))
        await userEvent.click(await screen.findByTestId('instruction-menu-discard'))
        await userEvent.click(screen.getByTestId('instruction-confirm-confirm'))
        await waitFor(() => expect(editor().state.doc.toString()).toBe('Theirs'))
        expect(mockShowToast).toHaveBeenCalledWith('What you typed here is discarded. This is your draft as it was saved somewhere else.')
        expect(location()).toBe('/instructions/INS-SEED')
        expect(screen.getByTestId('instruction-row-INS-SEED')).toBeInTheDocument()
    }, 15000)

    test('a 409 at commit says why and reloads the instruction', async () => {
        await editVc()
        const body = { error: 'Version 5 was committed after your draft started from v4.', code: 'VERSION_CHANGED_SINCE_DRAFT', params: { base: '4', current: '5' } }
        ;(versioningService.commitDraft as jest.Mock).mockRejectedValue(new VersioningError(serverMessageText(body), 409, body.code, body.params))
        await commitNow()
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(serverMessageText(body)))
        expect(mockRefresh).toHaveBeenCalled()
        expect(screen.getByTestId('instruction-version')).toHaveTextContent('Draft · changes since v4')
    })

    test.each([
        ['INSTRUCTION_PART_DUPLICATE', 'An instruction can hold each part only once.', {}],
        ['INSTRUCTION_NEW_PART_EMPTY', 'A new part needs a name and some text before you commit.', {}],
        ['CONTENT_BLOCKED', 'This instruction has words the content rules don\'t allow.', {}],
    ])('a refused commit (%s) is shown as the app words its code', async (code, english, params) => {
        await editVc()
        const body = { error: english, code, params }
        ;(versioningService.commitDraft as jest.Mock).mockRejectedValue(new VersioningError(serverMessageText(body), 400, code, params))
        await commitNow()
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(serverMessageText(body)))
        expect(screen.getByTestId('instruction-version')).toHaveTextContent('Draft · changes since v4')
    })

    test('PART_NOT_FOUND turns the named box into its text, to commit again', async () => {
        await editVc()
        const body = { error: 'The part "Citations" doesn\'t exist any more, or you can\'t see it.', code: 'PART_NOT_FOUND', params: { name: 'Citations' } }
        ;(versioningService.commitDraft as jest.Mock).mockRejectedValueOnce(new VersioningError(serverMessageText(body), 400, body.code, body.params))
        await commitNow()
        await waitFor(() => expect(sheetBlocks()).toEqual([{ type: 'text', text: trimmed(`Your profession -\n1. You are a VC. Be brief.\n\n${CITATIONS_TEXT}`) }]))
        expect(mockShowToast).toHaveBeenCalledWith('Citations is gone, so its text is now part of the instruction. Commit again to save it.')
        expect(mockShowToast).not.toHaveBeenCalledWith(serverMessageText(body))
        ;(versioningService.commitDraft as jest.Mock).mockResolvedValue({ version: 5 })
        await waitFor(() => expect(screen.getByTestId('instruction-commit')).toBeEnabled())
        await commitNow()
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Committed as v5'))
    })
})

describe('a draft whose box names a part deleted since', () => {
    const GONE_TEXT = 'Old rules -\n1. Keep each slide to one claim.'
    // The delete froze the box into text: the latest version holds no part block.
    const RULES: InstructionResponse = {
        id: 'INS-RULES', version: 6, name: 'Deck rules', instruction: `Intro.\n\n${GONE_TEXT}`, role: 'OWNER', createdAt: '2026-12-23T10:00:00Z',
        blocks: [{ type: 'text', text: `Intro.\n\n${GONE_TEXT}` }], parts: [], usageCount: 0, draft: { baseVersion: 5, updatedAt: 'now' },
    }
    const frozenAt = (versions: Record<number, boolean>) => jest.spyOn(versioningService, 'getVersion').mockImplementation(async (_t, _k, _id, version) => ({
        summary: { version, reason: 'COMMITTED', createdAt: 'now', authorId: 'C1' }, text: '',
        snapshot: { frozen: versions[version] ? { 'PRT-GONE': { name: 'Old rules', version: 2, text: GONE_TEXT } } : {} },
    }))

    beforeEach(() => {
        upsertInstruction(RULES)
        ;(versioningService.getDraft as jest.Mock).mockImplementation(async (_t, _type, id) => (id === 'INS-RULES'
            ? {
                publishedVersion: 6, rebaseable: true, draft: { baseVersion: 5, rev: 2, updatedAt: 'now' },
                snapshot: { name: 'Deck rules', blocks: [{ type: 'text', text: 'Intro.' }, { type: 'part', partId: 'PRT-GONE', version: null }] },
            }
            : { publishedVersion: 1, draft: null }))
        ;(partService.getPart as jest.Mock).mockImplementation(async (_t, id) => {
            if (id === 'PRT-GONE') throw new ServerMessageError('Not found', 404, 'PART_NOT_FOUND', { name: 'PRT-GONE' })
            return CITATIONS
        })
    })

    test('the box shows the text the draft\'s base version froze, and says the part is no longer available', async () => {
        const read = frozenAt({ 5: true })
        renderAt('/instructions/INS-RULES')

        const box = await screen.findByTestId('part-box-1')
        await waitFor(() => expect(within(box).getByTestId('part-box-1-text')).toHaveTextContent(GONE_TEXT.replace('\n', ' ')))
        expect(within(box).getByTestId('part-box-1-name')).toHaveTextContent('Old rules')
        expect(within(box).getByTestId('part-box-1-owner')).toHaveTextContent(/^no longer available$/)
        expect(within(box).getByTestId('part-box-1-follow-latest')).toBeDisabled()
        expect(read).toHaveBeenCalledWith('tok', 'instructions', 'INS-RULES', 5)
        await userEvent.click(within(box).getByTestId('part-box-1-menu'))
        expect(await screen.findByTestId('part-box-1-remove')).toBeInTheDocument()
        expect(screen.queryByTestId('part-box-1-open')).not.toBeInTheDocument()
        expect(screen.queryByTestId('part-box-1-update')).not.toBeInTheDocument()
        await userEvent.keyboard('{Escape}')

        const body = { error: 'The part "PRT-GONE" doesn\'t exist any more, or you can\'t see it.', code: 'PART_NOT_FOUND', params: { name: 'PRT-GONE', partId: 'PRT-GONE' } }
        ;(versioningService.commitDraft as jest.Mock).mockRejectedValueOnce(new VersioningError(serverMessageText(body), 400, body.code, body.params))
        typeInEditor(editor(), ' More.')
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalled(), { timeout: 3000 })
        await userEvent.click(screen.getByTestId('instruction-commit'))
        userEvent.click(screen.getByTestId('instruction-commit-confirm'))

        await waitFor(() => expect(sheetBlocks()).toEqual([{ type: 'text', text: expect.stringContaining(GONE_TEXT) }]))
        expect(mockShowToast).toHaveBeenCalledWith('Old rules is gone, so its text is now part of the instruction. Commit again to save it.')
    })

    test('without it in the base version, the version before the part became text has it', async () => {
        const read = frozenAt({ 3: true })
        ;(versioningService.getVersionHistory as jest.Mock).mockResolvedValue({
            type: 'instructions', entityId: 'INS-RULES', publishedVersion: 6, draft: null,
            versions: [
                { version: 6, reason: 'PART_REMOVED', createdAt: 'now', authorId: 'System', details: { partId: 'PRT-GONE' } },
                { version: 5, reason: 'COMMITTED', createdAt: 'now', authorId: 'C1' },
                { version: 4, reason: 'PART_REMOVED', createdAt: 'now', authorId: 'System', details: { partId: 'PRT-GONE' } },
            ],
        })
        renderAt('/instructions/INS-RULES')

        const box = await screen.findByTestId('part-box-1')
        await waitFor(() => expect(within(box).getByTestId('part-box-1-text')).toHaveTextContent(GONE_TEXT.replace('\n', ' ')))
        expect(read).toHaveBeenCalledWith('tok', 'instructions', 'INS-RULES', 5)
        expect(read).toHaveBeenCalledWith('tok', 'instructions', 'INS-RULES', 3)
        expect(within(box).getByTestId('part-box-1-owner')).toHaveTextContent(/^no longer available$/)
    })

    const placedOnly = (described: Record<string, unknown>) => {
        upsertInstruction({
            ...RULES, version: 7, draft: null,
            blocks: [{ type: 'text', text: 'Intro.' }, { type: 'part', partId: 'PRT-HID', version: null }],
            parts: [{ partId: 'PRT-HID', name: 'Hidden rules', version: null, renderedVersion: 2, unavailable: true, text: GONE_TEXT, ...described }],
        })
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue({ publishedVersion: 7, draft: null })
    }

    test.each([
        ['not shared, by its creator', { creatorName: 'alex' }, /^by alex · not shared with you$/],
        ['not shared, its creator unnamed', {}, /^by the owner · not shared with you$/],
        ['deleted', { deleted: true }, /^no longer available$/],
    ])('a part the instruction describes as unavailable (%s) keeps its text and says so', async (_case, described, owner) => {
        placedOnly(described)
        renderAt('/instructions/INS-RULES')

        const box = await screen.findByTestId('part-box-1')
        expect(within(box).getByTestId('part-box-1-owner')).toHaveTextContent(owner)
        expect(within(box).getByTestId('part-box-1-text')).toHaveTextContent(GONE_TEXT.replace('\n', ' '))
        expect(within(box).getByTestId('part-box-1-follow-latest')).toBeDisabled()
        expect(partService.getPart).not.toHaveBeenCalledWith('tok', 'PRT-HID')
    })

    test('when no version has it, the box stays empty and still says so', async () => {
        frozenAt({})
        renderAt('/instructions/INS-RULES')

        const box = await screen.findByTestId('part-box-1')
        await waitFor(() => expect(within(box).getByTestId('part-box-1-owner')).toHaveTextContent(/^no longer available$/))
        await waitFor(() => expect(versioningService.getVersionHistory).toHaveBeenCalledWith('tok', 'instructions', 'INS-RULES', null, 20))
        expect(within(box).getByTestId('part-box-1-text')).toHaveTextContent(/^$/)
    })
})

describe('reading only', () => {
    test('shared to view: boxes read only, no Add a part, no starters, no pill', async () => {
        upsertInstruction({ ...SHARED, blocks: [{ type: 'text', text: 'Review.' }, { type: 'part', partId: 'PRT-LIB', version: 3 }], parts: TEMPLATE.parts })
        renderAt('/instructions/INS-SH')
        const box = await screen.findByTestId('part-box-1')
        expect(within(box).getByTestId('part-box-1-follow-latest')).toBeDisabled()
        await userEvent.click(within(box).getByTestId('part-box-1-menu'))
        expect(await screen.findByTestId('part-box-1-open')).toBeInTheDocument()
        expect(screen.queryByTestId('part-box-1-remove')).not.toBeInTheDocument()
        expect(screen.queryByTestId('part-box-1-update')).not.toBeInTheDocument()
        expect(editor().state.readOnly).toBe(true)
        expect(screen.queryByTestId('instruction-sheet-add-part')).not.toBeInTheDocument()
        expect(screen.queryByTestId('instruction-sheet-make-part')).not.toBeInTheDocument()
    })

    test('a past version: the boxes are records, only their names link', async () => {
        jest.spyOn(instructionService, 'getInstructionVersion').mockResolvedValue({ ...VC, version: 3 })
        renderAt('/instructions/INS-VC?version=3')
        const box = await screen.findByTestId('part-box-1')
        expect(within(box).getByTestId('part-box-1-follow-latest')).toBeDisabled()
        expect(within(box).queryByTestId('part-box-1-menu')).toBeNull()
        expect(screen.queryByTestId('instruction-sheet-foot')).toHaveTextContent('words')
        expect(screen.queryByTestId('instruction-sheet-add-part')).not.toBeInTheDocument()
    })
})
