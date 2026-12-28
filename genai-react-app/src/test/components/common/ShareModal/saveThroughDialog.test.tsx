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
import * as versioningService from '../../../../services/versioningService'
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

type Role = 'OWNER' | 'EDIT'

/**
 * Who can open the item, as the server knows it. The first [failing] grants answer 500, and aren't made. A search
 * for a person finds BO.
 */
function accessServer(held: string[], failing = 0) {
    const access = new Set(held)
    const changes: string[] = []
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    global.fetch = jest.fn(async (address: string, init: RequestInit = {}) => {
        const url = new URL(String(address), 'http://server')
        if (url.pathname.endsWith('/shared')) return answer(Array.from(access).map(customerId => ({ customerId, username: customerId.toLowerCase(), role: 'VIEW' })))
        if (url.pathname.endsWith('/users/search')) return answer([{ customerId: 'BO', username: 'bo' }])
        if (!url.pathname.endsWith('/share')) return answer({})
        const customerId = init.method === 'POST' ? JSON.parse(String(init.body)).targetCustomerId : url.searchParams.get('targetCustomerId')
        const made = init.method !== 'POST' || failing-- <= 0
        changes.push(`${init.method} ${customerId} ${made ? 200 : 500}`)
        if (made && init.method === 'POST') access.add(customerId)
        if (made && init.method === 'DELETE') access.delete(customerId)
        return answer({}, made ? 200 : 500)
    }) as unknown as typeof fetch
    return { access, changes }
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

beforeEach(() => {
    jest.useFakeTimers()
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
