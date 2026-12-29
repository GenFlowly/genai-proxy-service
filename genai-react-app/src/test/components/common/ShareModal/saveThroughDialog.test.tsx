import React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import '@testing-library/jest-dom'
import ConversationHeader from '../../../../components/widgets/ConversationHeader/ConversationHeader'
import { LayoutProvider } from '../../../../context/LayoutContext'
import { useCustomerAgents } from '../../../../hooks/queries/useCustomerAgents'
import * as instructionService from '../../../../services/instructionService'
import * as moderationService from '../../../../services/moderationService'
import * as partService from '../../../../services/partService'
import { forgetGrants } from '../../../../services/sharingService'
import * as versioningService from '../../../../services/versioningService'
import { leavePage } from '../../../../utils/accountFetch'
import { ALL, VC, desktop, mockAuth, part, renderAt, seedStore } from '../../../pages/InstructionsPage/instructionsPageHarness'
import { createTestQueryClient } from '../../../utils/queryWrapper'

jest.mock('../../../../components/navbar/Navbar', () => () => null)
jest.mock('../../../../context/AuthContext', () => ({ useAuth: jest.fn() }))
const mockShowToast = jest.fn()
jest.mock('../../../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }))
const mockDesktop = desktop
jest.mock('../../../../hooks/useResponsiveBreakpoints', () => ({ useResponsiveBreakpoints: () => mockDesktop }))
jest.mock('../../../../context/AIContext', () => ({ useAI: () => ({ setSelectedInstructionId: jest.fn(), setSystemPrompt: jest.fn() }) }))
const mockConversation = jest.fn()
jest.mock('../../../../context/ConversationContext', () => ({ useConversation: () => mockConversation() }))
jest.mock('../../../../hooks/useConversationOutline', () => ({ useConversationOutline: () => ({ items: [], currentId: null, scrollToTurn: jest.fn() }) }))
jest.mock('../../../../hooks/queries/useCustomerAgents', () => ({ useCustomerAgents: jest.fn() }))
jest.mock('@genflowly/component-library', () => {
    const actual = jest.requireActual('@genflowly/component-library')
    return { ...actual, BlockEditor: jest.requireActual('../../../utils/blockEditorSpy').default }
})

// Whole pages, each opened and saved more than once.
jest.setTimeout(20_000)

type Role = 'OWNER' | 'EDIT'

/**
 * Who can open the item, as the server knows it. The first [failing] grants answer 500, and aren't made. While [slow],
 * the server works on a change until `finish`, which makes it then, and answers it or not; [slow] can name whose access.
 * A search for a person finds one by its first two letters.
 */
function accessServer(held: string[], failing = 0, slow: boolean | string = false) {
    const access = new Set(held)
    const changes: string[] = []
    const server = { access, changes, slow, finish: async (_answers = true) => {} }
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    global.fetch = jest.fn(async (address: string, init: RequestInit = {}) => {
        const url = new URL(String(address), 'http://server')
        if (url.pathname.endsWith('/shared')) return answer(Array.from(access).map(customerId => ({ customerId, username: customerId.toLowerCase(), role: 'VIEW' })))
        if (url.pathname.endsWith('/users/search')) {
            const username = url.searchParams.get('username')!.slice(0, 2)
            return answer([{ customerId: username.toUpperCase(), username }])
        }
        if (!url.pathname.endsWith('/share')) return answer({})
        const customerId = init.method === 'POST' ? JSON.parse(String(init.body)).targetCustomerId : url.searchParams.get('targetCustomerId')
        const made = init.method !== 'POST' || failing-- <= 0
        changes.push(`${init.method} ${customerId} ${made ? 200 : 500}`)
        if (server.slow === true || server.slow === customerId) {
            server.slow = false
            const answers = await new Promise<boolean>(resolve => { server.finish = async (given = true) => { resolve(given); await pass(50) } })
            if (init.method === 'POST') access.add(customerId)
            else access.delete(customerId)
            if (!answers) throw new TypeError('Failed to fetch')
            return answer({})
        }
        if (made && init.method === 'POST') access.add(customerId)
        if (made && init.method === 'DELETE') access.delete(customerId)
        return answer({}, made ? 200 : 500)
    }) as unknown as typeof fetch
    return server
}

const pass = async (ms: number) => {
    for (let done = 0; done < ms; done += 50) await act(async () => { jest.advanceTimersByTime(50) })
}
/** Longer than every wait of a grant together. */
const EVERY_WAIT_MS = 8000

const openDialog = async (testId: string) => {
    fireEvent.click(screen.getByTestId(testId))
    await pass(100)
}
const choose = (label: string) => fireEvent.click(screen.getByLabelText(label))
const save = async () => {
    fireEvent.click(screen.getByText('Save'))
    await pass(100)
}

/** Each page with the dialog: how it opens, and how its item goes to everyone. */
const PAGES = {
    chat: {
        share: 'conversation-share-button',
        show: (role: Role) => {
            mockConversation.mockReturnValue({ conversationId: 'C1', conversationTitle: 'Chat', conversationRole: role })
            return render(
                <QueryClientProvider client={createTestQueryClient()}>
                    <MemoryRouter initialEntries={['/chat/C1']}><LayoutProvider><ConversationHeader /></LayoutProvider></MemoryRouter>
                </QueryClientProvider>,
            )
        },
    },
    instruction: {
        share: 'instruction-manage-sharing',
        show: (role: Role) => {
            seedStore(ALL.map(instruction => instruction.id === VC.id ? { ...VC, role } : instruction))
            return renderAt(`/instructions/${VC.id}`)
        },
    },
    part: {
        share: 'part-manage-sharing',
        show: (role: Role) => {
            jest.spyOn(partService, 'getPart').mockResolvedValue(part('PRT-CIT', 'Citations', { role }))
            return renderAt('/instructions/parts/PRT-CIT')
        },
    },
}

/** Each test has a time of its own: a change without an answer counts for minutes. */
let now = Date.now()

beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(now += 600_000)
    forgetGrants()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    mockShowToast.mockClear()
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: jest.fn(async () => {}) }, configurable: true })
    seedStore()
    mockAuth()
    mockConversation.mockReturnValue({ resetConversation: jest.fn() })
    ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [] } })
    jest.spyOn(partService, 'listParts').mockResolvedValue({ parts: [], nextCursor: null })
    jest.spyOn(partService, 'getPartFollowers').mockResolvedValue({ followers: [], hidden: 0, failed: [] })
    jest.spyOn(instructionService, 'getInstructionUsage').mockResolvedValue({ usageCount: 0, conversations: [] })
    jest.spyOn(moderationService, 'getSharedItemOwner').mockResolvedValue({ ownerCustomerId: 'C2', ownerName: 'Alex', ownerUsername: 'alex', canBlock: true } as any)
    jest.spyOn(versioningService, 'getDraft').mockResolvedValue({ publishedVersion: 4, draft: null })
    jest.spyOn(versioningService, 'getVersionHistory').mockResolvedValue({ type: 'parts', entityId: 'I1', publishedVersion: 4, draft: null, versions: [] })
})

afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
})

describe("the owner's last save decides who can open the item (UA-851)", () => {
    test('a part that Publish still tries to put in the Library, saved as private: nobody can open it', async () => {
        const { access, changes } = accessServer(['BO'], 1)
        PAGES.part.show('OWNER')
        await pass(200)
        fireEvent.click(screen.getByTestId('part-publish'))
        await pass(50)
        await openDialog(PAGES.part.share)
        choose('Not shared (Private)')
        await save()
        expect(mockShowToast).toHaveBeenCalledWith('Sharing saved.')
        await pass(EVERY_WAIT_MS)
        expect(changes).toEqual(['POST PUBLIC 500', 'DELETE PUBLIC 200', 'DELETE BO 200'])
        expect(Array.from(access)).toEqual([])
    })

    test.each(Object.entries(PAGES))('%s: "everyone" is still tried when the page is left; opened again and saved for some people, it is for them alone', async (_kind, { share, show }) => {
        const { access } = accessServer(['BO'], 1)
        const page = show('OWNER')
        await pass(200)
        await openDialog(share)
        choose('Make public to everyone')
        await save()
        page.unmount()
        show('OWNER')
        await pass(200)
        await openDialog(share)
        expect(screen.getByLabelText('Share with only some users')).toBeChecked()
        await save()
        await pass(EVERY_WAIT_MS)
        expect(Array.from(access)).toEqual(['BO'])
    })

    const PRIVATE_SAVES = Object.entries(PAGES).flatMap(([kind, page]) => [
        [kind, 'OWNER', ['DELETE PUBLIC 200', 'POST BO 500', 'DELETE PUBLIC 200', 'DELETE BO 200'], page],
        [kind, 'EDIT', ['POST BO 500', 'DELETE BO 200'], page],
    ] as const)
    test.each(PRIVATE_SAVES)('%s (%s): a person is still tried when the page is left; opened again and saved as private, nobody can open it', async (_kind, role, asked, { share, show }) => {
        const { access, changes } = accessServer([], 1)
        const page = show(role)
        await pass(200)
        await openDialog(share)
        choose('Share with only some users')
        fireEvent.change(screen.getByPlaceholderText('Search username...'), { target: { value: 'bob' } })
        await pass(600)
        fireEvent.click(screen.getByText('bo'))
        await save()
        page.unmount()
        show(role)
        await pass(200)
        await openDialog(share)
        expect(screen.getByLabelText('Not shared (Private)')).toBeChecked()
        await save()
        await pass(EVERY_WAIT_MS)
        expect(changes).toEqual(asked)
        expect(Array.from(access)).toEqual([])
    })

    const everyoneClosedAndSavedAsPrivate = async ({ share, show }: (typeof PAGES)[keyof typeof PAGES]) => {
        const server = accessServer([], 0, true)
        show('OWNER')
        await pass(200)
        await openDialog(share)
        choose('Make public to everyone')
        await save()
        fireEvent.click(screen.getByText('×'))
        await pass(100)
        await openDialog(share)
        expect(screen.getByLabelText('Not shared (Private)')).toBeChecked()
        mockShowToast.mockClear()
        await save()
        await pass(2000)
        expect(server.changes).toEqual(['POST PUBLIC 200'])
        expect(mockShowToast).not.toHaveBeenCalled()
        return server
    }
    const PRIVATE_SAVED = /^(Sharing saved\.|Share settings updated)/
    const EVERYONE_MAY = 'May still be able to open it: everyone.'

    test.each(Object.entries(PAGES))('%s: "everyone" is still being saved as the dialog is closed; opened again and saved as private, nobody can open it', async (_kind, page) => {
        const server = await everyoneClosedAndSavedAsPrivate(page)
        await server.finish()
        await pass(EVERY_WAIT_MS)
        expect(server.changes).toEqual(['POST PUBLIC 200', 'DELETE PUBLIC 200'])
        expect(Array.from(server.access)).toEqual([])
        // The older save says nothing, and no link to a private item is copied
        expect(mockShowToast.mock.calls).toEqual([[expect.stringMatching(PRIVATE_SAVED)]])
        expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
    })

    test.each(Object.entries(PAGES))('%s: the account is signed out while a save is still tried: the page says nothing of it', async (_kind, { share, show }) => {
        const server = accessServer([], 9)
        show('OWNER')
        await pass(200)
        await openDialog(share)
        choose('Make public to everyone')
        await save()
        expect(server.changes).toEqual(['POST PUBLIC 500'])
        await act(async () => leavePage())
        await pass(EVERY_WAIT_MS)
        expect(server.changes).toEqual(['POST PUBLIC 500'])
        expect(mockShowToast).not.toHaveBeenCalled()
    })

    test('a part that Publish still tries to put in the Library when the account is signed out: neither does that', async () => {
        const server = accessServer([], 9)
        PAGES.part.show('OWNER')
        await pass(200)
        fireEvent.click(screen.getByTestId('part-publish'))
        await pass(100)
        await act(async () => leavePage())
        await pass(EVERY_WAIT_MS)
        expect(server.changes).toEqual(['POST PUBLIC 500'])
        expect(mockShowToast).not.toHaveBeenCalled()
    })

    test.each(Object.entries(PAGES))('%s: saved as private, then for everyone before that has ended: the last words are of the newer save', async (_kind, { share, show }) => {
        const server = accessServer(['BO'])
        show('OWNER')
        await pass(200)
        await openDialog(share)
        choose('Not shared (Private)')
        server.slow = 'BO'
        await save()
        expect(server.changes).toEqual(['DELETE PUBLIC 200', 'DELETE BO 200'])
        fireEvent.click(screen.getByText('×'))
        await pass(100)
        await openDialog(share)
        choose('Make public to everyone')
        mockShowToast.mockClear()
        await save()
        await pass(100)
        expect(server.changes).toEqual(['DELETE PUBLIC 200', 'DELETE BO 200', 'POST PUBLIC 200'])
        await server.finish()
        await pass(EVERY_WAIT_MS)
        expect(Array.from(server.access)).toEqual(['PUBLIC'])
        expect(mockShowToast.mock.calls.filter(([said]) => PRIVATE_SAVED.test(said))).toHaveLength(1)
    })

    test.each(Object.entries(PAGES))("%s: saved for somebody else while a person's access, which the dialog doesn't show, is still being made: the page names that person", async (_kind, { share, show }) => {
        const server = accessServer([])
        const add = async (who: string) => {
            await openDialog(share)
            choose('Share with only some users')
            fireEvent.change(screen.getByPlaceholderText('Search username...'), { target: { value: who } })
            await pass(600)
            fireEvent.click(screen.getByText(who.slice(0, 2)))
            await save()
        }
        show('EDIT')
        await pass(200)
        server.slow = 'BO'
        await add('bob')
        fireEvent.click(screen.getByText('×'))
        await pass(100)
        await add('cyd')
        expect(server.changes).toEqual(['POST BO 200', 'POST CY 200'])
        expect(mockShowToast.mock.calls).toEqual([['May still be able to open it: @bo.']])
        await server.finish()
        expect(Array.from(server.access)).toEqual(['CY', 'BO'])
    })

    test('a save that ends after the dialog was closed leaves the one opened since as it is', async () => {
        const server = accessServer([], 0, true)
        PAGES.chat.show('OWNER')
        await pass(200)
        await openDialog(PAGES.chat.share)
        choose('Make public to everyone')
        await save()
        fireEvent.click(screen.getByText('×'))
        await pass(100)
        await openDialog(PAGES.chat.share)
        choose('Share with only some users')
        await server.finish()
        await pass(EVERY_WAIT_MS)
        expect(screen.getByLabelText('Share with only some users')).toBeChecked()
        expect(server.changes).toEqual(['POST PUBLIC 200'])
    })

    test.each(Object.entries(PAGES))('%s: when "everyone" never gets its answer, the private save says that everyone may still open it', async (_kind, page) => {
        const server = await everyoneClosedAndSavedAsPrivate(page)
        await server.finish(false)
        await pass(100)
        expect(server.changes).toEqual(['POST PUBLIC 200', 'DELETE PUBLIC 200'])
        expect(mockShowToast).toHaveBeenCalledWith(EVERYONE_MAY)
        await pass(EVERY_WAIT_MS)
        expect(server.changes).toHaveLength(2)
        expect(mockShowToast).not.toHaveBeenCalledWith(expect.stringMatching(PRIVATE_SAVED))
    })

    test.each([[true, 'Sharing saved.'], [false, EVERYONE_MAY]] as const)('a part that Publish is still putting in the Library, saved as private: nobody can open it (answered: %s)', async (answers, said) => {
        const server = accessServer([], 0, true)
        PAGES.part.show('OWNER')
        await pass(200)
        fireEvent.click(screen.getByTestId('part-publish'))
        await pass(50)
        await openDialog(PAGES.part.share)
        await save()
        await pass(2000)
        expect(server.changes).toEqual(['POST PUBLIC 200'])
        await server.finish(answers)
        await pass(EVERY_WAIT_MS)
        expect(server.changes).toEqual(['POST PUBLIC 200', 'DELETE PUBLIC 200'])
        expect(Array.from(server.access)).toEqual([])
        expect(mockShowToast).toHaveBeenLastCalledWith(said)
    })

    test.each([[true, 'Citations is out of the Library. Instructions that use it keep the text they have.'], [false, EVERYONE_MAY]] as const)('a part saved for everyone in the dialog, then taken out with Unpublish: that waits too (answered: %s)', async (answers, said) => {
        const server = accessServer([], 0, true)
        jest.spyOn(partService, 'getPart').mockResolvedValue(part('PRT-CIT', 'Citations', { role: 'OWNER', visibility: 'public' }))
        renderAt('/instructions/parts/PRT-CIT')
        await pass(200)
        await openDialog(PAGES.part.share)
        choose('Make public to everyone')
        await save()
        mockShowToast.mockClear()
        fireEvent.click(screen.getByTestId('part-unpublish'))
        await pass(2000)
        expect(server.changes).toEqual(['POST PUBLIC 200'])
        await server.finish(answers)
        await pass(EVERY_WAIT_MS)
        expect(server.changes).toEqual(['POST PUBLIC 200', 'DELETE PUBLIC 200'])
        expect(Array.from(server.access)).toEqual([])
        expect(mockShowToast).toHaveBeenCalledWith(said)
    })

    test.each(Object.entries(PAGES))("%s: somebody it is shared with to edit takes everyone's access away: nothing is asked, and the page says who can", async (_kind, { share, show }) => {
        const { changes } = accessServer(['PUBLIC'])
        show('EDIT')
        await pass(200)
        await openDialog(share)
        expect(screen.getByLabelText('Make public to everyone')).toBeChecked()
        choose('Not shared (Private)')
        await save()
        await pass(EVERY_WAIT_MS)
        expect(changes).toEqual([])
        expect(mockShowToast.mock.calls).toEqual([['Can still open it: everyone. Only the owner can change that.']])
    })

    test('somebody a part is shared with to edit has no button for the Library: only its owner may use it', async () => {
        accessServer([])
        PAGES.part.show('EDIT')
        await pass(200)
        expect(screen.getByTestId(PAGES.part.share)).toBeInTheDocument()
        expect(screen.queryByTestId('part-publish')).not.toBeInTheDocument()
    })

    test.each(Object.entries(PAGES))("%s: somebody it is shared with to edit doesn't ask for what only the owner may do", async (_kind, { share, show }) => {
        const { changes } = accessServer(['BO'])
        show('EDIT')
        await pass(200)
        await openDialog(share)
        choose('Not shared (Private)')
        await save()
        await pass(EVERY_WAIT_MS)
        expect(changes).toEqual(['DELETE BO 200'])
    })
})
