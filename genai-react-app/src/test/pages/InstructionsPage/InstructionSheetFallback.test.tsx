import React from 'react'
import { screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import * as instructionService from '../../../services/instructionService'
import * as partService from '../../../services/partService'
import * as versioningService from '../../../services/versioningService'
import { useCustomerAgents } from '../../../hooks/queries/useCustomerAgents'
import { VC, desktop, mockAuth, renderAt, seedStore } from './instructionsPageHarness'

jest.mock('../../../components/navbar/Navbar', () => () => <div data-testid="navbar" />)
jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }))
jest.mock('../../../context/ToastContext', () => ({ useToast: () => ({ showToast: jest.fn() }) }))
const mockBreakpoints = jest.fn()
jest.mock('../../../hooks/useResponsiveBreakpoints', () => ({ useResponsiveBreakpoints: () => mockBreakpoints() }))
jest.mock('../../../context/AIContext', () => ({ useAI: () => ({ setSelectedInstructionId: jest.fn(), setSystemPrompt: jest.fn() }) }))
jest.mock('../../../context/ConversationContext', () => ({ useConversation: () => ({ resetConversation: jest.fn() }) }))
jest.mock('../../../hooks/queries/useCustomerAgents', () => ({ useCustomerAgents: jest.fn() }))
jest.mock('../../../pages/InstructionsPage/useSheetParts', () => ({
    useSheetParts: () => { throw new Error('The editor could not draw a box') },
    savedTextOf: () => '',
}))

beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    seedStore([VC])
    mockAuth()
    mockBreakpoints.mockReturnValue(desktop)
    ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [] } })
    jest.spyOn(partService, 'listParts').mockResolvedValue({ parts: [], nextCursor: null })
    jest.spyOn(instructionService, 'getInstructionUsage').mockResolvedValue({ usageCount: 0, conversations: [] })
    jest.spyOn(instructionService, 'getInstructionSharedUsers').mockResolvedValue([])
    jest.spyOn(versioningService, 'getDraft').mockResolvedValue({ publishedVersion: 4, draft: null })
    jest.spyOn(versioningService, 'getVersionHistory').mockResolvedValue({ type: 'instructions', entityId: 'INS-VC', publishedVersion: 4, versions: [] })
})

afterEach(() => (console.error as jest.Mock).mockRestore())

test('a sheet that fails to draw leaves the page up, with the instruction\'s text', async () => {
    renderAt('/instructions/INS-VC')
    const failed = await screen.findByTestId('instruction-sheet-failed')
    expect(failed).toHaveTextContent("This instruction couldn't open in the editor.")
    expect(failed).toHaveTextContent('You tie up or cite evidence')
    expect(screen.getByTestId('instructions-sidebar')).toBeInTheDocument()
    expect(screen.getByTestId('instruction-version')).toHaveTextContent('v4')
})
