import React from 'react';
import { render, screen, act } from '@testing-library/react';
import TokenCounter from '../../../../../components/widgets/SidebarWidgets/TokenCounter/TokenCounter';
import { useSidebarWidget } from '../../../../../hooks/useSidebarWidget';
import { OlderTurnsContext, OlderTurnsContextValue } from '../../../../../context/OlderTurnsContext';
import '@testing-library/jest-dom';

// Mocks
jest.mock('../../../../../hooks/useSidebarWidget');

// editorPrompt moved to the ConversationUI context (perf split); tests set
// this variable to control what the component reads from it
let mockEditorPrompt = '';
jest.mock('../../../../../context/ConversationContext', () => ({
    useConversationUI: () => ({ editorPrompt: mockEditorPrompt }),
}));

jest.mock('../../../../../hooks/useVendorDisplayNames', () => ({
    useVendorDisplayNames: () => (id: string) => ({ OPENAI: 'OpenAI', CLAUDE: 'Anthropic' } as Record<string, string>)[id] ?? id,
}));

const draftBlock = {
    conversationBlockId: 'block-1',
    prompt: '',
    responseMessages: [],
    isLoading: false,
    status: 'draft' as const,
}

describe('TokenCounter', () => {
    const mockUseSidebarWidget = useSidebarWidget as jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();

        // Default Context — no active block, no prompt
        mockEditorPrompt = '';
        mockUseSidebarWidget.mockReturnValue({
            conversation: {
                activeBlockId: '',
                conversationBlockList: []
            }
        });

        // Fake timers for debouncing
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('renders with 0 tokens initially', () => {
        render(<TokenCounter />);

        // Wait for effect (debounced)
        act(() => {
            jest.advanceTimersByTime(600);
        });

        expect(screen.getByTestId('token-counter-widget')).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Tokens' })).toBeInTheDocument();
        expect(screen.getByTestId('token-count-display')).toHaveTextContent(/^0$/);
        expect(screen.getByTestId('token-usage-empty')).toHaveTextContent('No replies yet');
    });

    test('estimates tokens when prompt is present', () => {
        mockEditorPrompt = 'Hello World'; // 11 chars → 3 tokens
        mockUseSidebarWidget.mockReturnValue({
            conversation: {
                activeBlockId: 'block-1',
                conversationBlockList: [draftBlock]
            }
        });

        render(<TokenCounter />);

        act(() => {
            jest.advanceTimersByTime(600);
        });

        expect(screen.getByTestId('token-count-display')).toHaveTextContent(/^3$/);
    });

    test('does not count until the debounce elapses', () => {
        mockEditorPrompt = 'Hello World';
        mockUseSidebarWidget.mockReturnValue({
            conversation: {
                activeBlockId: 'block-1',
                conversationBlockList: [draftBlock]
            }
        });

        render(<TokenCounter />);

        act(() => {
            jest.advanceTimersByTime(300);
        });
        expect(screen.getByTestId('token-count-display')).toHaveTextContent(/^0$/);

        act(() => {
            jest.advanceTimersByTime(300);
        });
        expect(screen.getByTestId('token-count-display')).toHaveTextContent(/^3$/);
    });

    test('shows 0 tokens when active block is resolved', () => {
        mockEditorPrompt = 'Some text';
        mockUseSidebarWidget.mockReturnValue({
            conversation: {
                activeBlockId: 'block-1',
                conversationBlockList: [{
                    ...draftBlock,
                    status: 'resolved' as const,
                    isLoading: false
                }]
            }
        });

        render(<TokenCounter />);

        act(() => {
            jest.advanceTimersByTime(600);
        });

        expect(screen.getByTestId('token-count-display')).toHaveTextContent(/^0$/);
    });

    test('lists each vendor\'s usage in this conversation, cached tokens and cost included', () => {
        const message = (id: string, aiVendor: string, usage: Record<string, number | null>) => ({
            messageId: id, text: 'answer', aiVendor, isLoading: false, ...usage,
        })
        mockUseSidebarWidget.mockReturnValue({
            conversation: {
                activeBlockId: '',
                conversationBlockList: [
                    { ...draftBlock, conversationBlockId: 'b1', status: 'resolved', responseMessages: [
                        message('m1', 'OPENAI', { inputTokens: 1200, outputTokens: 300, totalTokens: 1500, tokensReadFromCache: 0, costUsd: 0.0012 }),
                        message('m2', 'CLAUDE', { inputTokens: 900, outputTokens: 200, totalTokens: 1100, tokensReadFromCache: 512, costUsd: 1.5 }),
                    ] },
                    { ...draftBlock, conversationBlockId: 'b2', status: 'resolved', responseMessages: [
                        message('m3', 'OPENAI', { inputTokens: 1800, outputTokens: 400, totalTokens: 2200, tokensReadFromCache: 1024, costUsd: 0.002 }),
                    ] },
                ],
            },
        });

        render(<TokenCounter />);

        const openai = screen.getByTestId('token-usage-OPENAI');
        expect(openai).toHaveTextContent('OpenAI');
        expect(openai).toHaveTextContent('$0.0032');
        expect(openai).toHaveTextContent('3,000');
        expect(openai).toHaveTextContent('700');
        expect(openai).toHaveTextContent('1,024');
        expect(openai).toHaveTextContent('3,700');

        const claude = screen.getByTestId('token-usage-CLAUDE');
        expect(claude).toHaveTextContent('Anthropic');
        expect(claude).toHaveTextContent('$1.50');
        expect(claude).toHaveTextContent('512');
        expect(screen.queryByTestId('token-usage-empty')).not.toBeInTheDocument();
    });

    test("a reply that also ran on another vendor counts each model's share under its own vendor", () => {
        mockUseSidebarWidget.mockReturnValue({
            conversation: {
                activeBlockId: '',
                conversationBlockList: [
                    { ...draftBlock, conversationBlockId: 'b1', status: 'resolved', responseMessages: [
                        {
                            messageId: 'm1', text: 'answer', aiVendor: 'OPENAI', model: 'gpt-5.4-nano', isLoading: false,
                            inputTokens: 1900, outputTokens: 298, totalTokens: 2198, tokensReadFromCache: 300, costUsd: 0.0011,
                            usageByModel: [
                                { aiVendor: 'OPENAI', model: 'gpt-5.4-nano', inputTokens: 900, outputTokens: 120, tokensReadFromCache: 300, costUsd: 0.0004 },
                                { aiVendor: 'xai', model: 'grok-4.3', inputTokens: 1000, outputTokens: 178, costUsd: 0.0007 },
                            ],
                        },
                    ] },
                    { ...draftBlock, conversationBlockId: 'b2', status: 'resolved', responseMessages: [
                        { messageId: 'm2', text: 'answer', aiVendor: 'OPENAI', isLoading: false,
                            inputTokens: 100, outputTokens: 50, totalTokens: 150, tokensReadFromCache: 0, costUsd: 0.0001 },
                    ] },
                ],
            },
        });

        render(<TokenCounter />);

        const openai = screen.getByTestId('token-usage-OPENAI');
        expect(openai).toHaveTextContent('$0.0005');
        expect(openai).toHaveTextContent('1,000');
        expect(openai).toHaveTextContent('170');
        expect(openai).toHaveTextContent('300');
        expect(openai).toHaveTextContent('1,170');

        const xai = screen.getByTestId('token-usage-xai');
        expect(xai).toHaveTextContent('xai');
        expect(xai).toHaveTextContent('$0.0007');
        expect(xai).toHaveTextContent('1,000');
        expect(xai).toHaveTextContent('178');
        expect(xai).toHaveTextContent('1,178');
    });

    test('the turns that are not loaded count too, also of a vendor only they used', () => {
        mockUseSidebarWidget.mockReturnValue({
            conversation: {
                activeBlockId: '',
                conversationBlockList: [{ ...draftBlock, conversationBlockId: 'b9', status: 'resolved', responseMessages: [
                    { messageId: 'm9', text: 'answer', aiVendor: 'OPENAI', isLoading: false,
                        inputTokens: 1000, outputTokens: 100, totalTokens: 1100, tokensReadFromCache: 10, costUsd: 0.5 },
                ] }],
            },
        });
        const usage = [
            { aiVendor: 'OPENAI', inputTokens: 5000, outputTokens: 700, totalTokens: 5700, tokensReadFromCache: 20, costUsd: 1.25 },
            { aiVendor: 'CLAUDE', inputTokens: 40, outputTokens: 2, totalTokens: 42, tokensReadFromCache: 0, costUsd: 0.75 },
        ];
        const card = (older: unknown) => (
            <OlderTurnsContext.Provider value={{ older } as OlderTurnsContextValue}><TokenCounter /></OlderTurnsContext.Provider>
        );
        const { rerender } = render(card({ cursor: 'c', turns: 8, usage }));

        const openai = screen.getByTestId('token-usage-OPENAI');
        expect(openai).toHaveTextContent('6,000');
        expect(openai).toHaveTextContent('800');
        expect(openai).toHaveTextContent('6,800');
        expect(openai).toHaveTextContent('30');
        expect(openai).toHaveTextContent('$1.75');
        expect(screen.getByTestId('token-usage-CLAUDE')).toHaveTextContent('$0.75');

        rerender(card(null));
        expect(screen.getByTestId('token-usage-OPENAI')).toHaveTextContent('1,100');
        expect(screen.queryByTestId('token-usage-CLAUDE')).not.toBeInTheDocument();
    });
});
