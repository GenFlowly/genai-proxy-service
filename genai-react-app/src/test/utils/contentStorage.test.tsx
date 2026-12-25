import React from 'react'
import { act, render, screen } from '@testing-library/react'
import { AIProvider, useAI } from '../../context/AIContext'
import { memoriesCache } from '../../services/memoriesService'
import { saveCachedProfile } from '../../services/userService'
import { customerAgentsCache, embeddingModelsCache, requestAgentsCache } from '../../services/defaultsCacheService'
import { saveHistoryCache } from '../../components/widgets/ConversationHistoryWidget/historyCache'
import { saveRecentInstructionsCache } from '../../components/common/InstructionPickerModal/recentInstructionsCache'
import { replaceInstructions, setInstructionsCustomer } from '../../stores/instructionsStore'
import { CONTENT_SUFFIXES, forgetDeviceContent, isContentKey } from '../../utils/contentStorage'

const mockUseAuth = jest.fn()
jest.mock('../../context/AuthContext', () => ({
    useAuth: () => mockUseAuth(),
    AuthProvider: ({ children }: any) => children,
}))

const CUSTOMER = 'CU-PHI'
// What a clinician might keep in the app: none of it may stay on the device after the tab closes.
const PHI = 'Patient Jane Roe, DOB 1961-04-02, hepatitis C viral load 2.1M IU/mL'

const entriesOf = (storage: Storage): string => JSON.stringify(Object.entries(storage))

function SystemPromptSetter() {
    const { setSystemPrompt } = useAI()
    return <button onClick={() => setSystemPrompt(`Always answer about ${PHI}`)}>set prompt</button>
}

function writeEveryContentCache(): void {
    memoriesCache.save(CUSTOMER, [{ memoryId: 'm1', text: PHI } as any])
    const history = { items: [{ conversationId: 'c1', title: PHI } as any], pinned: [], lastKey: null, hasMore: false, projects: [{ projectId: 'p1', name: PHI } as any], projectItems: {} }
    saveHistoryCache(CUSTOMER, 'chat', history)
    saveHistoryCache(CUSTOMER, 'build', history)
    saveRecentInstructionsCache(CUSTOMER, [{ id: 'i1', version: 1, name: 'Intake', instruction: PHI } as any])
    setInstructionsCustomer(CUSTOMER)
    replaceInstructions(CUSTOMER, [{ id: 'i2', version: 1, name: 'Notes', instruction: PHI } as any])
    requestAgentsCache.save(CUSTOMER, { entries: [{ requestType: 'CONVERSATION_TITLE', prompt: PHI }] } as any, 1)
    customerAgentsCache.save(CUSTOMER, { agents: [{ graphId: 'g1', name: PHI }] } as any, 1)
    embeddingModelsCache.save(CUSTOMER, { vendorModels: [{ note: PHI }] } as any, 1)
    saveCachedProfile({ customerId: CUSTOMER, name: PHI, email: 'jane.roe@example.com' } as any)
}

describe("the account's content in browser storage", () => {
    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        setInstructionsCustomer(null)
        mockUseAuth.mockReturnValue({ customerId: CUSTOMER, customerInstructions: [] })
    })

    test('no cache writes memories, instructions, the system prompt, titles, projects, agents or the profile to localStorage', () => {
        writeEveryContentCache()
        render(<AIProvider><SystemPromptSetter /></AIProvider>)
        act(() => screen.getByText('set prompt').click())

        expect(entriesOf(localStorage)).not.toContain(PHI)
        expect(entriesOf(localStorage)).not.toContain('jane.roe@example.com')
        expect(Object.keys(localStorage).filter(isContentKey)).toEqual([])
        // The tab still has them for a fast reload
        expect(entriesOf(sessionStorage)).toContain(PHI)
        for (const suffix of CONTENT_SUFFIXES) {
            expect(sessionStorage.getItem(`${CUSTOMER}_${suffix}`)).not.toBeNull()
        }
    })

    test('what an older version left in localStorage is removed, preferences and ids stay', () => {
        for (const suffix of CONTENT_SUFFIXES) localStorage.setItem(`${CUSTOMER}_${suffix}`, PHI)
        localStorage.setItem(`${CUSTOMER}_prompt_editor_content_conv-1`, PHI)
        localStorage.setItem('theme', 'dark')
        localStorage.setItem('customerId', CUSTOMER)
        localStorage.setItem(`${CUSTOMER}_selected_agent_id`, 'g1')
        localStorage.setItem(`${CUSTOMER}_ai_preferences`, '{}')

        forgetDeviceContent()

        expect(entriesOf(localStorage)).not.toContain(PHI)
        expect(Object.keys(localStorage).sort()).toEqual(['CU-PHI_ai_preferences', 'CU-PHI_selected_agent_id', 'customerId', 'theme'])
    })

    test('a cache clear forgets the tab copy and any localStorage copy', () => {
        memoriesCache.save(CUSTOMER, [{ memoryId: 'm1', text: PHI } as any])
        localStorage.setItem(`${CUSTOMER}_memories_cache_v1`, PHI)

        memoriesCache.clear()

        expect(sessionStorage.getItem(`${CUSTOMER}_memories_cache_v1`)).toBeNull()
        expect(localStorage.getItem(`${CUSTOMER}_memories_cache_v1`)).toBeNull()
        expect(memoriesCache.load(CUSTOMER)).toBeNull()
    })
})
