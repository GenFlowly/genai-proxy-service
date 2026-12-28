import React, { useSyncExternalStore } from 'react'
import { render } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import InstructionsPage, { InstructionEditRedirect } from '../../../pages/InstructionsPage/InstructionsPage'
import { EdgeSwipeProvider } from '../../../context/EdgeSwipeContext'
import { LayoutProvider } from '../../../context/LayoutContext'
import { useAuth } from '../../../context/AuthContext'
import { InstructionResponse } from '../../../models/instruction.models'
import { PartResponse } from '../../../models/part.models'
import { getInstructions, replaceInstructions, setInstructionsCustomer, subscribeInstructions } from '../../../stores/instructionsStore'
import { createTestQueryClient } from '../../utils/queryWrapper'
import { DraftState, getDraft, saveDraft } from '../../../services/versioningService'

export const desktop = { width: 1440, height: 1000, isMobile: false, isNarrow: false }
export const phone = { width: 390, height: 844, isMobile: true, isNarrow: true }

export const CITATIONS_TEXT = 'Citations -\n1. You tie up or cite evidence to whatever you say.'

export const VC: InstructionResponse = {
    id: 'INS-VC',
    version: 4,
    name: 'Early-Stage AI/Tech VC',
    instruction: `Your profession -\n1. You are a VC.\n\n${CITATIONS_TEXT}`,
    role: 'OWNER',
    createdAt: '2026-11-30T12:00:00Z',
    blocks: [
        { type: 'text', text: 'Your profession -\n1. You are a VC.' },
        { type: 'part', partId: 'PRT-CIT', version: null },
    ],
    parts: [{
        partId: 'PRT-CIT', name: 'Citations', creatorName: 'nkrt', visibility: 'private', role: 'OWNER',
        version: null, renderedVersion: 4, latestVersion: 4, unavailable: false, text: CITATIONS_TEXT,
    }],
    usageCount: 44,
    lastUsedAt: '2026-11-30T09:04:00Z',
    draft: null,
}

export const GPA: InstructionResponse = {
    id: 'INS-GPA', version: 2, name: 'General Purpose Assistant', instruction: 'You are a helpful assistant.', role: 'OWNER',
    createdAt: '2026-10-01T12:00:00Z', usageCount: 131, lastUsedAt: '2026-12-01T12:00:00Z', draft: null,
}

export const QRE: InstructionResponse = {
    id: 'INS-QRE', version: 1, name: 'Query Rewrite Expert', instruction: 'Rewrite the query.', role: 'OWNER',
    createdAt: '2026-09-01T12:00:00Z', usageCount: 0, draft: null,
}

export const DRAFT0: InstructionResponse = {
    id: 'INS-NEW', version: 0, name: '', instruction: '', role: 'OWNER', usageCount: 0,
    draft: { baseVersion: 0, updatedAt: '2026-12-22T12:00:00Z' },
}

export const SHARED: InstructionResponse = {
    id: 'INS-SH', version: 3, name: 'Shared Reviewer', instruction: 'Review the deck.', role: 'VIEW',
    createdAt: '2026-08-01T12:00:00Z', usageCount: 0, draft: null,
}

export const ALL = [VC, GPA, QRE, DRAFT0, SHARED]

/** An instruction committed as v1 with its Citations part at v2; the part's v3 re-rendered it as v2. */
export const PITCH_OLD_RULES = 'Citations -\n1. Cite the slide a claim comes from.\n2. Say when the deck gives no source.'
export const PITCH_NEW_RULES = `${PITCH_OLD_RULES}\n3. Quote numbers exactly as the deck shows them.`
const pitchPart = (renderedVersion: number, text: string): NonNullable<InstructionResponse['parts']>[number] => ({
    partId: 'PRT-PITCH', name: '[ui-test] Citations', creatorName: 'nkrt', visibility: 'private', role: 'OWNER',
    version: null, renderedVersion, latestVersion: renderedVersion, unavailable: false, text,
})
export const PITCH_V1: InstructionResponse = {
    id: 'INS-PITCH',
    version: 1,
    name: '[ui-test] Seed Pitch Reviewer',
    instruction: `You review seed pitch decks.\n\n${PITCH_OLD_RULES}`,
    role: 'OWNER',
    createdAt: '2026-12-23T10:00:00Z',
    blocks: [
        { type: 'text', text: 'You review seed pitch decks.' },
        { type: 'part', partId: 'PRT-PITCH', version: null },
    ],
    parts: [pitchPart(2, PITCH_OLD_RULES)],
    usageCount: 0,
    draft: null,
}
export const PITCH_V2: InstructionResponse = {
    ...PITCH_V1,
    version: 2,
    instruction: `You review seed pitch decks.\n\n${PITCH_NEW_RULES}`,
    createdAt: '2026-12-23T10:05:00Z',
    parts: [pitchPart(3, PITCH_NEW_RULES)],
}

export const part = (id: string, name: string, extra: Partial<PartResponse> = {}): PartResponse => ({
    id, version: 1, name, text: `${name} text.`, role: 'OWNER', creatorId: 'C1', creatorName: 'nkrt', visibility: 'private',
    ...extra,
})

export const mockRefresh = jest.fn()
export const mockLogin = jest.fn()

/** The auth context, reading the real instructions store so write-throughs show. */
export function mockAuth(overrides: Record<string, unknown> = {}) {
    ;(useAuth as jest.Mock).mockImplementation(() => ({
        // eslint-disable-next-line react-hooks/rules-of-hooks
        customerInstructions: useSyncExternalStore(subscribeInstructions, getInstructions),
        refreshInstructions: mockRefresh,
        isInstructionsLoaded: true,
        isAuthenticated: true,
        isSignedOut: false,
        isOnboarding: false,
        customerId: 'C1',
        cacheVersions: { agents: 1, requestAgents: 1, projects: 1, instructions: 7, parts: 2 },
        loginWithRedirect: mockLogin,
        entitlements: { canShare: true },
        user: { sub: 'auth0|c1', email: 'c1@example.com', name: 'nkrt' },
        getAccessTokenSilently: jest.fn().mockResolvedValue('tok'),
        ...overrides,
    }))
}

/** The store holds [list], stamped with the counters mockAuth reports, so no list is fetched. */
export function seedStore(list: InstructionResponse[] = ALL) {
    localStorage.clear()
    setInstructionsCustomer(null)
    setInstructionsCustomer('C1')
    replaceInstructions('C1', list, '7.2')
}

function LocationProbe() {
    const location = useLocation()
    return <div data-testid="location">{location.pathname + location.search}</div>
}

export function renderAt(path: string) {
    const client = createTestQueryClient()
    const result = render(
        <QueryClientProvider client={client}>
            <LayoutProvider>
                <MemoryRouter initialEntries={[path]}>
                    <EdgeSwipeProvider>
                        <Routes>
                            <Route path="/chat" element={<div data-testid="chat-page" />} />
                            <Route path="/build" element={<div data-testid="build-page" />} />
                            <Route path="/instructions" element={<InstructionsPage view="root" />} />
                            <Route path="/instructions/new" element={<InstructionsPage view="new" />} />
                            <Route path="/instructions/parts" element={<InstructionsPage view="parts" />} />
                            <Route path="/instructions/parts/library" element={<InstructionsPage view="library" />} />
                            <Route path="/instructions/parts/new" element={<InstructionsPage view="newPart" />} />
                            <Route path="/instructions/parts/:partId" element={<InstructionsPage view="part" />} />
                            <Route path="/instructions/parts/:partId/history" element={<InstructionsPage view="partHistory" />} />
                            <Route path="/instructions/:instructionId" element={<InstructionsPage view="sheet" />} />
                            <Route path="/instructions/:instructionId/edit" element={<InstructionEditRedirect />} />
                            <Route path="/instructions/:instructionId/history" element={<InstructionsPage view="history" />} />
                            <Route path="/instructions/:instructionId/usage" element={<InstructionsPage view="usage" />} />
                        </Routes>
                        <LocationProbe />
                    </EdgeSwipeProvider>
                </MemoryRouter>
            </LayoutProvider>
        </QueryClientProvider>,
    )
    return { ...result, client }
}

/** Lets the mocked versioning calls hold each draft as it was saved last, as the server does: a read of it gives that. */
export function keepDrafts() {
    const saving = saveDraft as jest.Mock
    const reading = getDraft as jest.Mock
    const save = saving.getMockImplementation()!
    const read = reading.getMockImplementation()!
    const held = new Map<string, DraftState>()
    saving.mockImplementation(async (token, type, id, request) => {
        const state = await save(token, type, id, request)
        held.set(id, { ...state, snapshot: request.snapshot })
        return state
    })
    reading.mockImplementation(async (token, type, id) => held.get(id) ?? read(token, type, id))
}
