import React from 'react';
import { render, act, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AIProvider, useAI } from '../../context/AIContext';
import { ConversationProvider, useConversation } from '../../context/ConversationContext';
import { createConversationTitle } from '../../services/createConversationTitleService';
import { generateTextStream } from '../../services/generateTextStreamService';

const mockAuth = {
    customerId: 'user123',
    isAuthenticated: true,
    isSessionAuthenticated: true,
    getAccessTokenSilently: () => Promise.resolve('token'),
    logout: () => undefined,
    customerInstructions: [],
    aiConfigPreferences: { preferredModels: [{ aiVendor: 'OPENAI', model: 'gpt-4' }] },
    aiVendorAPIKeyStatusList: [],
};
jest.mock('../../context/AuthContext', () => ({ useAuth: () => mockAuth }));
jest.mock('../../context/LayoutContext', () => ({ useLayout: () => ({ setHistoryWidgetExpanded: () => undefined }) }));
jest.mock('../../context/ToastContext', () => ({ useToast: () => ({ showToast: () => undefined }) }));
jest.mock('../../services/generateTextStreamService', () => ({
    ...jest.requireActual('../../services/generateTextStreamService'),
    generateTextStream: jest.fn(),
}));
jest.mock('../../services/conversationService');
jest.mock('../../services/createConversationTitleService');
jest.mock('../../services/getAIUsageService');

const PIECES = 60;
let settingsDraws = 0;

const Settings = () => {
    useAI();
    settingsDraws += 1;
    return null;
};

const Chat = () => {
    const { conversationBlockList, addNewConversationBlockWithId, generateResponsesStream, setActiveBlockId } = useConversation();
    return (
        <>
            <div data-testid="text">{conversationBlockList[0]?.responseMessages[0]?.text ?? ''}</div>
            <button onClick={() => { addNewConversationBlockWithId('next'); setActiveBlockId('next'); }}>follow up</button>
            <button onClick={() => { void generateResponsesStream('conv-default', 'Hello'); }}>send</button>
        </>
    );
};

test('a reply that streams under an open follow-up draws nothing that reads the AI settings', async () => {
    (createConversationTitle as jest.Mock).mockResolvedValue({ title: 'A title' });
    let write: (text: string) => void = () => undefined;
    (generateTextStream as jest.Mock).mockImplementation((...args: any[]) => {
        write = args[2];
        args[3]?.({ conversationId: 'c1', responseMessageId: 'rm1' });
        return new Promise(() => undefined);
    });
    render(<MemoryRouter><AIProvider><Settings /><ConversationProvider><Chat /></ConversationProvider></AIProvider></MemoryRouter>);
    await act(async () => { screen.getByText('send').click(); });
    await act(async () => { screen.getByText('follow up').click(); });
    settingsDraws = 0;

    for (let i = 0; i < PIECES; i++) {
        await act(async () => { write('a'); await new Promise(resolve => setTimeout(resolve, 20)); });
    }

    expect(screen.getByTestId('text').textContent).toBe('a'.repeat(PIECES));
    expect(settingsDraws).toBe(0);
});
