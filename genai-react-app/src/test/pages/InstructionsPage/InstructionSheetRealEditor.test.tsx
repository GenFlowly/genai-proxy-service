import React from 'react'
import { screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import * as instructionService from '../../../services/instructionService'
import * as partService from '../../../services/partService'
import * as versioningService from '../../../services/versioningService'
import { useCustomerAgents } from '../../../hooks/queries/useCustomerAgents'
import { GPA, desktop, mockAuth, renderAt, seedStore } from './instructionsPageHarness'

jest.mock('../../../components/navbar/Navbar', () => () => <div data-testid="navbar" />)
jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }))
jest.mock('../../../context/ToastContext', () => ({ useToast: () => ({ showToast: jest.fn() }) }))
const mockBreakpoints = jest.fn()
jest.mock('../../../hooks/useResponsiveBreakpoints', () => ({ useResponsiveBreakpoints: () => mockBreakpoints() }))
jest.mock('../../../context/AIContext', () => ({ useAI: () => ({ setSelectedInstructionId: jest.fn(), setSystemPrompt: jest.fn() }) }))
jest.mock('../../../context/ConversationContext', () => ({ useConversation: () => ({ resetConversation: jest.fn() }) }))
jest.mock('../../../hooks/queries/useCustomerAgents', () => ({ useCustomerAgents: jest.fn() }))

// The library's own CodeMirror sheet, as the page mounts it: text only.
beforeEach(() => {
    seedStore([GPA])
    mockAuth()
    mockBreakpoints.mockReturnValue(desktop)
    ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [] } })
    jest.spyOn(partService, 'listParts').mockResolvedValue({ parts: [], nextCursor: null })
    jest.spyOn(instructionService, 'getInstructionUsage').mockResolvedValue({ usageCount: 0, conversations: [] })
    jest.spyOn(instructionService, 'getInstructionSharedUsers').mockResolvedValue([])
    jest.spyOn(versioningService, 'getDraft').mockResolvedValue({ publishedVersion: 2, draft: null })
    jest.spyOn(versioningService, 'getVersionHistory').mockResolvedValue({ type: 'instructions', entityId: 'INS-GPA', publishedVersion: 2, versions: [] })
})

test('the sheet holds the instruction in the library editor, with its word count', async () => {
    renderAt('/instructions/INS-GPA')
    const editor = await screen.findByTestId('instruction-sheet-editor')
    await waitFor(() => expect(editor.querySelector('.cm-content')).toHaveTextContent(GPA.instruction))
    expect(editor.querySelector('.cm-content')).toHaveAttribute('aria-label', 'Instruction text')
    expect(await screen.findByTestId('instruction-sheet-words')).toHaveTextContent('5 words')
})

test('an empty sheet shows the editor\'s placeholder', async () => {
    renderAt('/instructions/new')
    const editor = await screen.findByTestId('instruction-sheet-editor')
    await waitFor(() => expect(editor).toHaveTextContent('Describe who the assistant is and how it should answer. Type / to add a part.'))
})
