import React from 'react'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import * as instructionService from '../../../services/instructionService'
import * as moderationService from '../../../services/moderationService'
import * as partService from '../../../services/partService'
import * as versioningService from '../../../services/versioningService'
import { VersioningError } from '../../../services/versioningService'
import { useCustomerAgents } from '../../../hooks/queries/useCustomerAgents'
import { ChangeReplacedError } from '../../../utils/changeOrder'
import { ServerMessageError, serverMessageText } from '../../../utils/serverMessage'
import { ModerationError } from '../../../services/moderationService'
import { PartFollowersResponse } from '../../../models/part.models'
import { clearEditor, editorView, typeInEditor } from '../../utils/codeMirror'
import { replaceInstructions } from '../../../stores/instructionsStore'
import {
    ALL, CITATIONS_TEXT, PITCH_NEW_RULES, PITCH_OLD_RULES, PITCH_V1, PITCH_V2, desktop, keepDrafts, mockAuth, mockRefresh, part, phone, renderAt, seedStore,
} from './instructionsPageHarness'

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
jest.mock('../../../components/common/ShareModal/ShareModal', () => function MockShareModal(props: any) {
    if (!props.isOpen) return null
    return (
        <div data-testid="share-modal">
            <button onClick={() => props.onSave('SPECIFIC', [{ customerId: 'c7', username: 'cy', role: 'VIEW' }], [{ customerId: 'c8', username: 'bo' }])}>Save sharing</button>
        </div>
    )
})

// Whole pages with the real editor.
jest.setTimeout(20_000)

const CITATIONS = part('PRT-CIT', 'Citations', { version: 4, text: CITATIONS_TEXT, updatedAt: '2026-11-30T12:00:00Z' })
const SHARED_PART = part('PRT-OPT', 'Options risk rules', { role: 'VIEW', creatorId: 'C2', creatorName: 'alex', visibility: 'shared', text: 'Never size a position above 2%.' })
const FOLLOWERS: PartFollowersResponse = {
    followers: [
        { instructionId: 'INS-VC', name: 'Early-Stage AI/Tech VC', mode: 'latest' },
        { instructionId: 'INS-GPA', name: 'General Purpose Assistant', mode: 'pinned', pinnedVersion: 3 },
    ],
    hidden: 2,
    failed: [{ instructionId: 'INS-TUT', name: 'Tutor', code: 'CONTENT_BLOCKED' }],
}

let current = { ...CITATIONS }

beforeEach(() => {
    jest.clearAllMocks()
    current = { ...CITATIONS }
    seedStore()
    mockAuth()
    mockBreakpoints.mockReturnValue(desktop)
    ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [] } })
    jest.spyOn(partService, 'listParts').mockResolvedValue({ parts: [CITATIONS], nextCursor: null })
    jest.spyOn(partService, 'getPart').mockImplementation(async (_t, id) => {
        if (id === 'PRT-OPT') return SHARED_PART
        if (id === 'PRT-NEW') return part('PRT-NEW', '', { version: 0, text: '' })
        if (id === 'PRT-GONE') throw new ServerMessageError('Not found', 404, 'PART_NOT_FOUND', { name: 'PRT-GONE' })
        return current
    })
    jest.spyOn(partService, 'getPartFollowers').mockResolvedValue(FOLLOWERS)
    jest.spyOn(partService, 'getPartSharedUsers').mockResolvedValue([{ customerId: 'c8', name: 'Bo', username: 'bo', role: 'VIEW' } as any])
    jest.spyOn(partService, 'sharePart').mockResolvedValue(undefined)
    jest.spyOn(partService, 'unsharePart').mockResolvedValue(undefined)
    jest.spyOn(partService, 'deletePart').mockResolvedValue(undefined)
    jest.spyOn(partService, 'createPartDraft').mockResolvedValue({ id: 'PRT-NEW' })
    jest.spyOn(instructionService, 'getInstructionUsage').mockResolvedValue({ usageCount: 0, conversations: [] })
    jest.spyOn(instructionService, 'getInstructionSharedUsers').mockResolvedValue([])
    jest.spyOn(moderationService, 'getSharedItemOwner').mockResolvedValue({ ownerCustomerId: 'C2', ownerName: 'Alex', ownerUsername: 'alex', canBlock: true } as any)
    jest.spyOn(versioningService, 'getDraft').mockImplementation(async (_t, _k, id) => (
        id === 'PRT-NEW'
            ? { publishedVersion: 0, draft: { baseVersion: 0, rev: 1, updatedAt: 'now' }, snapshot: null }
            : { publishedVersion: 4, draft: null }
    ))
    jest.spyOn(versioningService, 'saveDraft').mockImplementation(async (_t, _k, _id, req: any) => ({
        publishedVersion: req.baseVersion, draft: { baseVersion: req.baseVersion, rev: (req.rev ?? 0) + 1, updatedAt: 'now' },
    }))
    jest.spyOn(versioningService, 'commitDraft').mockResolvedValue({ version: 5 })
    jest.spyOn(versioningService, 'getVersionHistory').mockResolvedValue({
        type: 'parts', entityId: 'PRT-CIT', publishedVersion: 4, draft: null,
        versions: [{ version: 4, reason: 'COMMITTED', createdAt: '2026-11-30T12:00:00Z', authorId: 'C1', message: 'Tighter wording' }, { version: 1, reason: 'CREATED', createdAt: '2026-10-01T12:00:00Z', authorId: 'C1' }],
    })
    jest.spyOn(window, 'confirm').mockReturnValue(true)
})

const location = () => screen.getByTestId('location').textContent

describe('the part page', () => {
    test('its name and text on the sheet; an edit saves the part\'s draft and Commit makes the next version', async () => {
        renderAt('/instructions/parts/PRT-CIT')
        expect(await screen.findByTestId('part-sheet-title')).toHaveValue('Citations')
        expect(editorView(screen.getByTestId('part-sheet-editor')).state.doc.toString()).toBe(CITATIONS_TEXT)
        expect(screen.getByTestId('sub-bar-title')).toHaveTextContent('Parts › Citations')
        expect(screen.getByTestId('part-version')).toHaveTextContent('v4')
        expect(screen.getByTestId('part-sheet-meta')).toHaveTextContent('v4 · committed Nov 30, 2026 · created by nkrt')
        expect(screen.getByTestId('parts-row-mine')).toHaveAttribute('aria-current', 'page')

        typeInEditor(editorView(screen.getByTestId('part-sheet-editor')), '\n5. Never cite a chat.')
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledWith('tok', 'parts', 'PRT-CIT', expect.objectContaining({
            baseVersion: 4, snapshot: { name: 'Citations', text: `${CITATIONS_TEXT}\n5. Never cite a chat.` },
        })), { timeout: 3000 })
        expect(await screen.findByTestId('part-version-draft')).toHaveTextContent('Draft1 change since v4')

        await userEvent.click(screen.getByTestId('part-commit'))
        current = { ...CITATIONS, version: 5, text: `${CITATIONS_TEXT}\n5. Never cite a chat.` }
        await userEvent.click(screen.getByTestId('part-commit-confirm'))
        await waitFor(() => expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'parts', 'PRT-CIT', expect.anything()))
        expect(mockShowToast).toHaveBeenCalledWith('Committed as v5')
        await waitFor(() => expect(screen.getByTestId('part-version')).toHaveTextContent('v5'))
    })

    test('Used in: each instruction with how it places the part, the ones you can\'t see, and the ones that couldn\'t update', async () => {
        renderAt('/instructions/parts/PRT-CIT')
        const usedIn = await screen.findByTestId('part-used-in')
        expect(await within(usedIn).findByTestId('part-follower-INS-VC')).toHaveTextContent('Early-Stage AI/Tech VCfollows latest')
        expect(within(usedIn).getByTestId('part-follower-INS-GPA')).toHaveTextContent('General Purpose Assistantpinned to v3')
        expect(within(usedIn).getByTestId('part-followers-hidden')).toHaveTextContent("and 2 you can't see")
        expect(within(usedIn).getByTestId('part-followers-failed')).toHaveTextContent("Couldn't update 1 instruction: Tutor")
        expect(within(usedIn).getByTestId('part-used-in-intro')).toHaveTextContent('The instructions you can see that use this part, and how each one places it.')
        await userEvent.click(within(usedIn).getByTestId('part-follower-INS-GPA'))
        expect(location()).toBe('/instructions/INS-GPA')
    })

    test('Details: version, creator, who can use it; Publish to the Library and Unpublish', async () => {
        renderAt('/instructions/parts/PRT-CIT')
        const details = await screen.findByTestId('part-details')
        expect(within(details).getByTestId('part-details-version')).toHaveTextContent('v4 · Nov 30, 2026')
        expect(within(details).getByTestId('part-details-visibility')).toHaveTextContent('Only you')

        current = { ...CITATIONS, visibility: 'public' }
        await userEvent.click(within(details).getByTestId('part-publish'))
        await waitFor(() => expect(partService.sharePart).toHaveBeenCalledWith('tok', 'PRT-CIT', 'PUBLIC', 'VIEW'))
        expect(mockShowToast).toHaveBeenCalledWith('Citations is in the Library now. Anyone can use it.')
        expect(await within(details).findByTestId('part-unpublish')).toBeInTheDocument()
        expect(within(details).getByTestId('part-details-visibility')).toHaveTextContent('In the Library')

        current = { ...CITATIONS }
        await userEvent.click(within(details).getByTestId('part-unpublish'))
        await waitFor(() => expect(partService.unsharePart).toHaveBeenCalledWith('tok', 'PRT-CIT', 'PUBLIC'))
        expect(await within(details).findByTestId('part-publish')).toBeInTheDocument()
    })

    test('who can use it isn\'t "Only you" before the part is read, nor when it can\'t be', async () => {
        let answer: (error?: Error) => void = () => {}
        jest.mocked(partService.getPart).mockImplementation(() => new Promise((resolve, reject) => {
            answer = error => error ? reject(error) : resolve(current)
        }))
        renderAt('/instructions/parts/PRT-CIT')
        const visibility = await screen.findByTestId('part-details-visibility')
        expect(visibility).toHaveTextContent('VisibilityLoading…')
        await waitFor(() => expect(partService.getPart).toHaveBeenCalled())
        await act(async () => answer(new Error('network')))
        await waitFor(() => expect(visibility).toHaveTextContent("VisibilityCouldn't load who can open this."))
    })

    test('a part taken out of the Library when it can\'t be read again who else has it isn\'t listed as private', async () => {
        jest.mocked(partService.getPartSharedUsers).mockResolvedValue([])
        renderAt('/instructions/parts/PRT-CIT')
        const publish = await screen.findByTestId('part-publish')
        await act(async () => {})
        jest.mocked(partService.getPartSharedUsers).mockRejectedValue(new Error('network'))
        current = { ...CITATIONS, visibility: 'public' }
        await userEvent.click(publish)
        const unpublish = await screen.findByTestId('part-unpublish')
        await act(async () => {})

        jest.mocked(partService.listParts).mockImplementation(() => new Promise(() => {}))
        await userEvent.click(unpublish)
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Citations is out of the Library. Instructions that use it keep the text they have.'))
        await userEvent.click(screen.getByTestId('parts-row-mine'))
        expect(await screen.findByTestId('part-row-PRT-CIT')).toHaveTextContent('yours · shared · v4')
    })

    test('a publish that a newer change took the place of says nothing (UA-851)', async () => {
        ;(partService.sharePart as jest.Mock).mockRejectedValue(new ChangeReplacedError())
        renderAt('/instructions/parts/PRT-CIT')
        await userEvent.click(await screen.findByTestId('part-publish'))
        await waitFor(() => expect(partService.sharePart).toHaveBeenCalled())
        await act(async () => {})
        expect(mockShowToast).not.toHaveBeenCalled()
        expect(screen.getByTestId('part-publish')).toBeInTheDocument()
    })

    test('a publish the content rules refuse says so', async () => {
        ;(partService.sharePart as jest.Mock).mockRejectedValue(new ModerationError('Blocked', 'CONTENT_BLOCKED'))
        renderAt('/instructions/parts/PRT-CIT')
        await userEvent.click(await screen.findByTestId('part-publish'))
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(expect.stringMatching(/content rules|filter|allowed/i)))
    })

    test('a publish of a part that is gone says so, without its id', async () => {
        ;(partService.sharePart as jest.Mock).mockRejectedValue(new ServerMessageError('Not found', 404, 'PART_NOT_FOUND', { name: 'PRT-CIT' }))
        renderAt('/instructions/parts/PRT-CIT')
        await userEvent.click(await screen.findByTestId('part-publish'))
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("This part doesn't exist any more, or you can't see it."))
    })

    test.each([
        ['no answer at all', new TypeError('Failed to fetch')],
        ["the server's own failure", new ServerMessageError('', 500, undefined)],
        ['too many requests', new ServerMessageError('', 429, undefined)],
    ])('a publish that may have been done all the same (%s) says so, and the page shows what the server has', async (_what, error) => {
        ;(partService.sharePart as jest.Mock).mockImplementation(async () => {
            current = { ...CITATIONS, visibility: 'public' }
            throw error
        })
        renderAt('/instructions/parts/PRT-CIT')
        await userEvent.click(await screen.findByTestId('part-publish'))
        expect(await screen.findByTestId('part-unpublish')).toBeInTheDocument()
        expect(mockShowToast.mock.calls).toEqual([['Access may not be saved: everyone.']])
        expect(screen.getByTestId('part-details-visibility')).toHaveTextContent('In the Library')
    })

    test('Manage sharing shares and unshares through the part routes; a forbidden share says why', async () => {
        renderAt('/instructions/parts/PRT-CIT')
        await userEvent.click(await screen.findByTestId('part-manage-sharing'))
        await userEvent.click(screen.getByText('Save sharing'))
        await waitFor(() => expect(partService.unsharePart).toHaveBeenCalledWith('tok', 'PRT-CIT', 'c8'))
        expect(partService.sharePart).toHaveBeenCalledWith('tok', 'PRT-CIT', 'c7', 'VIEW')
        expect(mockShowToast).toHaveBeenCalledWith('Sharing saved.')

        const body = { error: "Only the part's creator and people it's shared with to edit can share it.", code: 'PART_SHARE_FORBIDDEN' }
        ;(partService.sharePart as jest.Mock).mockRejectedValue(new ServerMessageError(serverMessageText(body), 403, body.code))
        await screen.findByTestId('part-manage-sharing')
        const read = (partService.getPartSharedUsers as jest.Mock).mock.calls.length
        await userEvent.click(screen.getByText('Save sharing'))
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(`Access not saved: @cy. ${serverMessageText(body)}`))
        await waitFor(() => expect(partService.getPartSharedUsers).toHaveBeenCalledTimes(read + 1))
    })

    test('Delete names the instructions that keep its text, then deletes', async () => {
        ;(partService.getPartFollowers as jest.Mock).mockResolvedValue({ followers: [FOLLOWERS.followers[0]], hidden: 0, failed: [] })
        renderAt('/instructions/parts/PRT-CIT')
        await screen.findByTestId('part-follower-INS-VC')
        await waitFor(() => expect(screen.getByTestId('parts-row-mine')).toHaveTextContent('Mine1'))
        await userEvent.click(screen.getByTestId('part-more'))
        await userEvent.click(await screen.findByTestId('part-menu-delete'))
        const dialog = screen.getByTestId('delete-part-dialog')
        expect(within(dialog).getByTestId('delete-part-freezing')).toHaveTextContent('Early-Stage AI/Tech VC uses it. Its box there becomes text, so nothing in it is lost.')
        await userEvent.click(within(dialog).getByTestId('delete-part-confirm'))
        await waitFor(() => expect(partService.deletePart).toHaveBeenCalledWith('tok', 'PRT-CIT', true))
        expect(mockShowToast).toHaveBeenCalledWith('Citations is deleted.')
        // The instructions whose boxes became text have new versions: the list fetches them.
        expect(mockRefresh).toHaveBeenCalled()
        await waitFor(() => expect(location()).toBe('/instructions/parts'))
        expect(screen.getByTestId('parts-row-mine')).toHaveTextContent(/^Mine$/)
        expect((partService.listParts as jest.Mock).mock.calls.filter(([, scope]) => scope === 'mine')).toHaveLength(1)
    })

    test('PART_IN_USE from others\' instructions stops the delete and names them', async () => {
        const body = { error: "Instructions still use this part, so it can't be deleted: Bo's VC.", code: 'PART_IN_USE', params: { names: "Bo's VC", count: '2', blocking: '1' } }
        ;(partService.deletePart as jest.Mock).mockRejectedValue(new ServerMessageError(serverMessageText(body), 409, body.code, body.params))
        renderAt('/instructions/parts/PRT-CIT')
        await screen.findByTestId('part-follower-INS-VC')
        await userEvent.click(screen.getByTestId('part-more'))
        await userEvent.click(await screen.findByTestId('part-menu-delete'))
        await userEvent.click(screen.getByTestId('delete-part-confirm'))
        expect(await screen.findByTestId('delete-part-blocked')).toHaveTextContent(serverMessageText(body))
        expect(screen.queryByTestId('delete-part-confirm')).not.toBeInTheDocument()
        expect(screen.getByTestId('delete-part-cancel')).toHaveTextContent('Close')
    })

    test('PART_DELETE_BUSY says to try again shortly: the part stays, and is deleted only when it is pressed again', async () => {
        const body = { code: 'PART_DELETE_BUSY', error: "An instruction that uses this part is being changed right now, so the part wasn't deleted. Try again shortly." }
        ;(partService.deletePart as jest.Mock).mockRejectedValueOnce(new ServerMessageError(serverMessageText(body), 409, body.code))
        renderAt('/instructions/parts/PRT-CIT')
        await screen.findByTestId('part-follower-INS-VC')
        await userEvent.click(screen.getByTestId('part-more'))
        await userEvent.click(await screen.findByTestId('part-menu-delete'))
        await userEvent.click(screen.getByTestId('delete-part-confirm'))
        expect(await screen.findByRole('alert')).toHaveTextContent(body.error)
        expect(partService.deletePart).toHaveBeenCalledTimes(1)
        expect(location()).toBe('/instructions/parts/PRT-CIT')
        await userEvent.click(screen.getByTestId('delete-part-confirm'))
        await waitFor(() => expect(location()).toBe('/instructions/parts'))
    })

    test('PART_IN_USE naming only your own instructions asks again, then deletes keeping their text', async () => {
        ;(partService.getPartFollowers as jest.Mock).mockResolvedValue({ followers: [], hidden: 0, failed: [] })
        const body = { error: 'In use: Tutor, Planner', code: 'PART_IN_USE', params: { names: 'Tutor, Planner', count: '2', blocking: '0' } }
        ;(partService.deletePart as jest.Mock).mockRejectedValueOnce(new ServerMessageError(serverMessageText(body), 409, body.code, body.params))
        renderAt('/instructions/parts/PRT-CIT')
        await screen.findByTestId('part-used-in')
        await userEvent.click(screen.getByTestId('part-more'))
        await userEvent.click(await screen.findByTestId('part-menu-delete'))
        expect(screen.queryByTestId('delete-part-freezing')).not.toBeInTheDocument()
        await userEvent.click(screen.getByTestId('delete-part-confirm'))
        expect(await screen.findByTestId('delete-part-freezing')).toHaveTextContent('2 of your instructions use it: Tutor, Planner.')
        expect(partService.deletePart).toHaveBeenLastCalledWith('tok', 'PRT-CIT', false)
        await userEvent.click(screen.getByTestId('delete-part-confirm'))
        await waitFor(() => expect(partService.deletePart).toHaveBeenLastCalledWith('tok', 'PRT-CIT', true))
    })

    test('shared to view: reads only, no Commit, Report the part in the menu', async () => {
        renderAt('/instructions/parts/PRT-OPT')
        expect(await screen.findByTestId('part-read-only')).toBeInTheDocument()
        expect(screen.getByTestId('part-sheet-title')).toHaveAttribute('readonly')
        expect(screen.queryByTestId('part-commit')).not.toBeInTheDocument()
        expect(versioningService.getDraft).not.toHaveBeenCalled()
        expect(screen.getByTestId('part-details-creator')).toHaveTextContent('alex')
        expect(screen.getByTestId('parts-row-shared')).toHaveAttribute('aria-current', 'page')
        await waitFor(() => expect(moderationService.getSharedItemOwner).toHaveBeenCalledWith('tok', 'PART', 'PRT-OPT'))
        await userEvent.click(screen.getByTestId('part-more'))
        expect(await screen.findByTestId('part-report')).toHaveTextContent('Report part')
    })

    test('Discard draft asks in the dialog first, then drops the draft', async () => {
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 4, draft: { baseVersion: 4, rev: 2, updatedAt: 'now' }, snapshot: { name: 'Citations', text: `${CITATIONS_TEXT}\n5. Never cite a chat.` },
        })
        jest.spyOn(versioningService, 'discardDraft').mockResolvedValue({ publishedVersion: 4, draft: null })
        renderAt('/instructions/parts/PRT-CIT')
        await waitFor(() => expect(editorView(screen.getByTestId('part-sheet-editor')).state.doc.toString()).toContain('Never cite a chat.'))

        await userEvent.click(screen.getByTestId('part-more'))
        await userEvent.click(screen.getByTestId('part-menu-discard'))
        expect(screen.getByTestId('part-confirm')).toHaveTextContent('Discard your draft? Its changes are lost.')
        await userEvent.click(screen.getByTestId('part-confirm-cancel'))
        expect(versioningService.discardDraft).not.toHaveBeenCalled()

        await userEvent.click(screen.getByTestId('part-more'))
        await userEvent.click(screen.getByTestId('part-menu-discard'))
        await userEvent.click(screen.getByTestId('part-confirm-confirm'))
        await waitFor(() => expect(versioningService.discardDraft).toHaveBeenCalledWith('tok', 'parts', 'PRT-CIT', 2))
        await waitFor(() => expect(editorView(screen.getByTestId('part-sheet-editor')).state.doc.toString()).toBe(CITATIONS_TEXT))
        expect(window.confirm).not.toHaveBeenCalled()
    })

    test('Discard after the draft was saved somewhere else opens that one and says so; it stays in the list as a draft (UA-861)', async () => {
        const changed = () => new VersioningError('Saved somewhere else.', 409, 'VERSION_DRAFT_CHANGED')
        const removed = jest.spyOn(versioningService, 'discardDraft').mockRejectedValue(changed())
        renderAt('/instructions/parts/PRT-CIT')
        await waitFor(() => expect(editorView(screen.getByTestId('part-sheet-editor')).state.doc.toString()).toBe(CITATIONS_TEXT))
        ;(versioningService.saveDraft as jest.Mock).mockRejectedValue(changed())
        ;(versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 4, draft: { baseVersion: 4, rev: 9, updatedAt: 'now' }, snapshot: { name: 'Citations', text: 'Theirs.' },
        })
        typeInEditor(editorView(screen.getByTestId('part-sheet-editor')), ' Mine.')
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalled(), { timeout: 3000 })

        await userEvent.click(screen.getByTestId('part-more'))
        await userEvent.click(await screen.findByTestId('part-menu-discard'))
        await userEvent.click(screen.getByTestId('part-confirm-confirm'))
        await waitFor(() => expect(editorView(screen.getByTestId('part-sheet-editor')).state.doc.toString()).toBe('Theirs.'))
        expect(mockShowToast).toHaveBeenCalledWith('What you typed here is discarded. This is your draft as it was saved somewhere else.')
        expect(removed).not.toHaveBeenCalled()
        expect(location()).toBe('/instructions/parts/PRT-CIT')
    }, 15000)

    test('a part you can\'t see says so', async () => {
        renderAt('/instructions/parts/PRT-GONE')
        expect(await screen.findByTestId('part-not-found')).toHaveTextContent("This part doesn't exist, or it isn't shared with you.")
    })

    test('its history opens in the frame', async () => {
        renderAt('/instructions/parts/PRT-CIT/history')
        expect(await screen.findByTestId('timeline-v4')).toHaveTextContent('Committed')
        expect(versioningService.getVersionHistory).toHaveBeenCalledWith('tok', 'parts', 'PRT-CIT', null, expect.any(Number))
    })
})

describe('a new part', () => {
    test('from the sidebar: a blank sheet; the first save makes it a draft, the first commit makes v1', async () => {
        renderAt('/instructions/INS-VC')
        await userEvent.click(await screen.findByTestId('parts-row-new'))
        expect(location()).toBe('/instructions/parts/new')
        const title = await screen.findByTestId('part-sheet-title')
        expect(title).toHaveAttribute('placeholder', 'Name this part')
        expect(screen.getByTestId('part-version')).toHaveTextContent('Draft · not committed yet')
        expect(screen.getByTestId('part-commit')).toBeDisabled()

        await userEvent.type(title, 'Tone')
        typeInEditor(editorView(screen.getByTestId('part-sheet-editor')), 'Be brief and warm.')
        await waitFor(() => expect(partService.createPartDraft).toHaveBeenCalledWith('tok', { name: 'Tone', text: 'Be brief and warm.' }), { timeout: 3000 })
        await waitFor(() => expect(location()).toBe('/instructions/parts/PRT-NEW'))
        expect(screen.getByTestId('part-sheet-title')).toHaveValue('Tone')
        // The lists come from an index that lags the write: the count moves without asking again.
        await waitFor(() => expect(screen.getByTestId('parts-row-mine')).toHaveTextContent('Mine2'))

        ;(versioningService.commitDraft as jest.Mock).mockResolvedValue({ version: 1 })
        await waitFor(() => expect(screen.getByTestId('part-commit')).toBeEnabled())
        await userEvent.click(screen.getByTestId('part-commit'))
        await userEvent.click(screen.getByTestId('part-commit-confirm'))
        await waitFor(() => expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'parts', 'PRT-NEW', expect.anything()))
        expect(mockShowToast).toHaveBeenCalledWith('Committed as v1')
        expect(screen.getByTestId('parts-row-mine')).toHaveTextContent('Mine2')
        expect((partService.listParts as jest.Mock).mock.calls.filter(([, scope]) => scope === 'mine')).toHaveLength(1)
    })

    test('emptied after its first save, the part stays, and what is typed next is saved into it; left empty, it goes (UA-861)', async () => {
        keepDrafts()
        const removed = jest.spyOn(versioningService, 'discardDraft').mockResolvedValue({ publishedVersion: 0, draft: null })
        const saves = () => (versioningService.saveDraft as jest.Mock).mock.calls.map(([, , id, req]) => [id, req.snapshot])
        renderAt('/instructions/parts/new')
        await userEvent.type(await screen.findByTestId('part-sheet-title'), 'Tone')
        await waitFor(() => expect(location()).toBe('/instructions/parts/PRT-NEW'), { timeout: 3000 })
        await waitFor(() => expect(screen.getByTestId('parts-row-mine')).toHaveTextContent('Mine2'))

        await userEvent.clear(screen.getByTestId('part-sheet-title'))
        await waitFor(() => expect(saves()).toContainEqual(['PRT-NEW', { name: '', text: '' }]), { timeout: 3000 })
        expect(removed).not.toHaveBeenCalled()

        typeInEditor(editorView(screen.getByTestId('part-sheet-editor')), 'Be brief.')
        await waitFor(() => expect(saves()).toContainEqual(['PRT-NEW', { name: '', text: 'Be brief.' }]), { timeout: 3000 })
        expect(removed).not.toHaveBeenCalled()

        clearEditor(editorView(screen.getByTestId('part-sheet-editor')))
        await userEvent.click(screen.getByTestId('instruction-row-INS-VC'))
        await waitFor(() => expect(removed).toHaveBeenCalledWith('tok', 'parts', 'PRT-NEW', expect.any(Number)))
        await waitFor(() => expect(screen.getByTestId('parts-row-mine')).toHaveTextContent('Mine1'))
    }, 15000)

    test('a first save without an answer: the part is looked for, and made again only by Try again (UA-851)', async () => {
        ;(partService.createPartDraft as jest.Mock).mockRejectedValueOnce(new ServerMessageError(serverMessageText({ code: 'ANSWER_LOST' }), 502, 'ANSWER_LOST'))
        const find = jest.spyOn(partService, 'findCreatedPart').mockResolvedValue(null)
        renderAt('/instructions/parts/new')
        await waitFor(() => expect(screen.getByTestId('parts-row-mine')).toHaveTextContent('Mine1'))
        await userEvent.type(await screen.findByTestId('part-sheet-title'), 'Tone')
        await waitFor(() => expect(find).toHaveBeenCalledTimes(1), { timeout: 6000 })
        const [, sent, before, draft] = find.mock.calls[0]
        expect([sent, before.has('PRT-CIT'), draft]).toEqual([{ name: 'Tone', text: '' }, true, true])
        expect(await screen.findByTestId('part-not-made')).toHaveTextContent("This isn't saved yet. What you typed is still here.Try again")
        await userEvent.type(screen.getByTestId('part-sheet-title'), ' rules')
        await new Promise(resolve => setTimeout(resolve, 1200))
        expect(partService.createPartDraft).toHaveBeenCalledTimes(1)

        await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
        await waitFor(() => expect(location()).toBe('/instructions/parts/PRT-NEW'))
        expect(partService.createPartDraft).toHaveBeenLastCalledWith('tok', { name: 'Tone rules' })
    }, 15000)

    test('a first save that made the part without an answer: it opens (UA-851)', async () => {
        ;(partService.createPartDraft as jest.Mock).mockRejectedValueOnce(new ServerMessageError(serverMessageText({ code: 'ANSWER_LOST' }), 502, 'ANSWER_LOST'))
        jest.spyOn(partService, 'findCreatedPart').mockResolvedValue(part('PRT-NEW', 'Tone', { version: 0 }))
        renderAt('/instructions/parts/new')
        await userEvent.type(await screen.findByTestId('part-sheet-title'), 'Tone')
        await waitFor(() => expect(location()).toBe('/instructions/parts/PRT-NEW'), { timeout: 6000 })
        expect(partService.createPartDraft).toHaveBeenCalledTimes(1)
    }, 15000)
})

test('phone: rows for Details, Used in and Versions under the sheet', async () => {
    mockBreakpoints.mockReturnValue(phone)
    renderAt('/instructions/parts/PRT-CIT')
    await screen.findByTestId('part-sheet')
    expect(screen.queryByTestId('part-dock')).not.toBeInTheDocument()
    expect(screen.getByTestId('detail-row-details')).toHaveTextContent('v4 · Only you')
    await waitFor(() => expect(screen.getByTestId('detail-row-used-in')).toHaveTextContent('4 instructions'))
    await userEvent.click(screen.getByTestId('detail-row-used-in'))
    expect(screen.getByTestId('part-follower-INS-VC')).toBeInTheDocument()
    expect(screen.getByTestId('detail-row-versions')).toHaveAttribute('href', '/instructions/parts/PRT-CIT/history')
    expect(screen.getByTestId('detail-row-versions')).toHaveTextContent('v4')
    expect(within(screen.getByTestId('part-sub-bar')).getByTestId('sub-bar-title')).toHaveTextContent(/^Citations$/)
    expect(screen.queryByTestId('part-version')).not.toBeInTheDocument()

    ;(versioningService.saveDraft as jest.Mock).mockRejectedValueOnce(new Error("Couldn't save the draft."))
    typeInEditor(editorView(screen.getByTestId('part-sheet-editor')), '\n5. Never cite a chat.')
    expect(await screen.findByTestId('part-save-failed', {}, { timeout: 3000 })).toHaveTextContent("Couldn't save the draft.")
    expect(screen.getByTestId('detail-row-versions')).toHaveTextContent('1 change since v4')
})

test('a part commit moves the instruction that follows it to the version it made, with the new text, no reload', async () => {
    seedStore([...ALL, PITCH_V1])
    current = part('PRT-PITCH', '[ui-test] Citations', { version: 2, text: PITCH_OLD_RULES })
    ;(versioningService.getDraft as jest.Mock).mockImplementation(async (_t, kind) => ({ publishedVersion: kind === 'parts' ? 2 : 1, draft: null }))
    ;(versioningService.commitDraft as jest.Mock).mockResolvedValue({ version: 3 })
    ;(partService.getPartFollowers as jest.Mock).mockResolvedValue({
        followers: [{ instructionId: 'INS-PITCH', name: '[ui-test] Seed Pitch Reviewer', mode: 'latest' }], hidden: 0, failed: [],
    })
    ;(versioningService.getVersionHistory as jest.Mock).mockImplementation(async (_t, kind) => (kind === 'parts'
        ? { type: 'parts', entityId: 'PRT-PITCH', publishedVersion: current.version, draft: null, versions: [{ version: current.version, reason: 'COMMITTED', createdAt: '2026-12-23T10:04:00Z', authorId: 'C1' }] }
        : {
            type: 'instructions', entityId: 'INS-PITCH', publishedVersion: 2, draft: null,
            versions: [
                { version: 2, reason: 'PART_UPDATED', createdAt: '2026-12-23T10:05:00Z', authorId: 'C1', details: { partId: 'PRT-PITCH', from: '2', to: '3' } },
                { version: 1, reason: 'CREATED', createdAt: '2026-12-23T10:00:00Z', authorId: 'C1' },
            ],
        }))
    jest.spyOn(instructionService, 'getInstructionSharedUsers').mockResolvedValue([])
    // The list route after the commit: the follower at the version the commit made.
    mockRefresh.mockImplementation(async () => replaceInstructions('C1', [...ALL, PITCH_V2]))
    renderAt('/instructions/parts/PRT-PITCH')

    const editor = await screen.findByTestId('part-sheet-editor')
    await waitFor(() => expect(editorView(editor).state.doc.toString()).toBe(PITCH_OLD_RULES))
    typeInEditor(editorView(editor), '\n3. Quote numbers exactly as the deck shows them.')
    await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledWith('tok', 'parts', 'PRT-PITCH', expect.objectContaining({
        snapshot: { name: '[ui-test] Citations', text: PITCH_NEW_RULES },
    })), { timeout: 3000 })
    await userEvent.click(screen.getByTestId('part-commit'))
    current = part('PRT-PITCH', '[ui-test] Citations', { version: 3, text: PITCH_NEW_RULES })
    await userEvent.click(screen.getByTestId('part-commit-confirm'))
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1))

    await userEvent.click(await screen.findByTestId('part-follower-INS-PITCH'))
    expect(location()).toBe('/instructions/INS-PITCH')
    expect(await screen.findByTestId('instruction-sheet-meta')).toHaveTextContent(/^v2 · committed/)
    const box = await screen.findByTestId(/^part-box-\d+-text$/)
    await waitFor(() => expect(box.textContent?.replace(/\s+/g, ' ')).toBe(PITCH_NEW_RULES.replace(/\s+/g, ' ')))
    const versions = screen.getByTestId('instruction-versions')
    expect(await within(versions).findByTestId('instruction-version-2')).toHaveTextContent('[ui-test] Citations v3 · automatic')
    expect(within(versions).getByTestId('instruction-version-2')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByTestId('instruction-commit')).toBeDisabled()
    mockRefresh.mockReset()
})
