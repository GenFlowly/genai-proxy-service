import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import ChatPage from '../../pages/ChatPage';
import { ConversationProvider } from '../../context/ConversationContext';

// Mock child components
jest.mock('../../components/navbar/Navbar', () => () => <div data-testid="navbar">Navbar</div>);
jest.mock('../../components/sections/ChatSidebar/ChatSidebar', () => () => <div data-testid="chat-sidebar">ChatSidebar</div>);
jest.mock('../../components/sections/AiSettingsDock/AiSettingsDock', () => () => <div data-testid="ai-settings-dock">AiSettingsDock</div>);
jest.mock('../../components/sections/CenterSection/CenterSection', () => ({ widgetIds }: any) => <div data-testid="center-section" data-widget-ids={JSON.stringify(widgetIds)}>CenterSection</div>);
jest.mock('../../components/widgets/ConversationHeader/ConversationHeader', () => () => <div data-testid="conversation-header">ConversationHeader</div>);

// Mock Config
jest.mock('../../config/PageWidgetConfig', () => ({
    getPageConfig: jest.fn(),
    getPageIdFromPath: jest.fn()
}));
const mockGetPageConfig = jest.requireMock('../../config/PageWidgetConfig').getPageConfig;


// Mock ConversationContext
const mockLoadConversation = jest.fn();
const mockResetConversation = jest.fn();

jest.mock('../../context/ConversationContext', () => ({
    useConversation: () => ({
        conversationId: global.mockContextId, // Dynamic mock based on global var for test setup
        conversationSpace: global.mockContextSpace,
        conversationTitle: global.mockContextId ? 'Trip to Kyoto' : null,
        loadConversation: mockLoadConversation,
        resetConversation: global.mockAnotherReset ?? mockResetConversation,
    }),
    ConversationProvider: ({ children }: any) => <div>{children}</div>
}));

// Mock react-router to spy on hooks
jest.mock('react-router', () => ({
    ...jest.requireActual('react-router'),
    useLocation: jest.fn(),
    useParams: jest.fn(),
    useNavigate: jest.fn()
}));
const mockUseLocation = jest.requireMock('react-router').useLocation;
const mockUseParams = jest.requireMock('react-router').useParams;
const mockUseNavigate = jest.requireMock('react-router').useNavigate;

describe('ChatPage Routing Logic', () => {
    beforeEach(() => {
        // Reset mocks and global state
        mockLoadConversation.mockClear();
        mockResetConversation.mockClear();
        global.mockContextId = null;
        global.mockContextSpace = null;
        global.mockAnotherReset = null;
        sessionStorage.clear();

        mockGetPageConfig.mockReturnValue({
            pageId: 'CHAT_PAGE',
            centerSection: ['CENTER'],
        });

        // Default behavior: use actual implementation
        mockUseLocation.mockImplementation(() => jest.requireActual('react-router').useLocation());
        mockUseParams.mockImplementation(() => jest.requireActual('react-router').useParams());
        mockUseNavigate.mockImplementation(() => jest.requireActual('react-router').useNavigate());
    });

    test('pins residual window scroll to 0 on mount and on pageshow', () => {
        const scrollToSpy = jest.spyOn(window, 'scrollTo').mockImplementation(() => {});
        // Simulate iOS leaving the window force-scrolled from a previous
        // keyboard session (restored by bfcache/history restoration)
        Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 120 });

        render(
            <MemoryRouter initialEntries={['/chat']}>
                <Routes>
                    <Route path="/chat" element={<ChatPage />} />
                </Routes>
            </MemoryRouter>
        );
        expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
        // A conversation may be shared publicly: the page asks search engines to leave it out
        expect(document.head.querySelector('meta[name="robots"]')).toHaveAttribute('content', 'noindex, nofollow');

        // Coming back from bfcache re-pins too
        scrollToSpy.mockClear();
        window.dispatchEvent(new Event('pageshow'));
        expect(scrollToSpy).toHaveBeenCalledWith(0, 0);

        // Already at 0 → no redundant scroll
        scrollToSpy.mockClear();
        (window as any).scrollY = 0;
        window.dispatchEvent(new Event('pageshow'));
        expect(scrollToSpy).not.toHaveBeenCalled();

        scrollToSpy.mockRestore();
        (window as any).scrollY = 0;
    });

    const renderChat = (path = '/chat') => render(
        <MemoryRouter initialEntries={[path]}>
            <Routes>
                <Route path="/chat" element={<ChatPage />} />
                <Route path="/chat/:conversationId" element={<ChatPage />} />
            </Routes>
        </MemoryRouter>
    );

    const setWidth = (width: number) => {
        act(() => {
            Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: width });
            window.dispatchEvent(new Event('resize'));
        });
    };

    afterEach(() => setWidth(1280));

    test('desktop: navbar, sidebar, the sub-bar inside the main panel, and the dock', () => {
        renderChat();

        expect(screen.getByTestId('navbar')).toBeInTheDocument();
        expect(document.title).toBe('New Chat | Unbiase AI');
        expect(screen.getByTestId('chat-sidebar')).toBeInTheDocument();
        expect(screen.getByTestId('ai-settings-dock')).toBeInTheDocument();

        const main = screen.getByRole('main');
        expect(main).toContainElement(screen.getByTestId('conversation-header'));
        expect(main).toContainElement(screen.getByTestId('center-section'));
        expect(screen.getByTestId('center-section')).toHaveAttribute('data-widget-ids', '["CENTER"]');
    });

    test('phone: no navbar or sidebar; the header overlays the conversation', () => {
        renderChat();
        setWidth(600);

        expect(screen.queryByTestId('navbar')).not.toBeInTheDocument();
        expect(screen.queryByTestId('chat-sidebar')).not.toBeInTheDocument();
        expect(screen.queryByRole('main')).not.toBeInTheDocument();
        expect(screen.getByTestId('conversation-header')).toBeInTheDocument();
        expect(screen.getByTestId('center-section')).toBeInTheDocument();
        // The AI Settings modal lives in the dock component on phones too
        expect(screen.getByTestId('ai-settings-dock')).toBeInTheDocument();
    });

    test('Loads conversation when URL has ID and context is different', async () => {
        global.mockContextId = null; // Context is empty

        render(
            <MemoryRouter initialEntries={['/chat/123']}>
                <Routes>
                    <Route path="/chat/:conversationId" element={<ChatPage />} />
                </Routes>
            </MemoryRouter>
        );

        await waitFor(() => {
            expect(mockLoadConversation).toHaveBeenCalledWith('123');
        });
    });

    test('asks once for a chat still on its way, also when the account becomes known meanwhile', () => {
        const page = () => (
            <MemoryRouter initialEntries={['/chat/123']}>
                <Routes>
                    <Route path="/chat/:conversationId" element={<ChatPage />} />
                </Routes>
            </MemoryRouter>
        );
        const { rerender } = render(page());
        // A reset for that account
        global.mockAnotherReset = jest.fn();
        rerender(page());

        expect(mockLoadConversation).toHaveBeenCalledTimes(1);
    });

    test('Does NOT load conversation if context ID matches URL ID', async () => {
        global.mockContextId = '123'; // Context already has this ID

        render(
            <MemoryRouter initialEntries={['/chat/123']}>
                <Routes>
                    <Route path="/chat/:conversationId" element={<ChatPage />} />
                </Routes>
            </MemoryRouter>
        );

        await waitFor(() => {
            expect(mockLoadConversation).not.toHaveBeenCalled();
        });
        expect(document.title).toBe('Trip to Kyoto | Unbiase AI');
    });

    test('Resets conversation when URL is base /chat but context has ID', async () => {
        global.mockContextId = '123'; // Context has previous chat

        render(
            <MemoryRouter initialEntries={['/chat']}>
                <Routes>
                    <Route path="/chat" element={<ChatPage />} />
                </Routes>
            </MemoryRouter>
        );

        await waitFor(() => {
            expect(mockResetConversation).toHaveBeenCalled();
        });
    });

    test('Resets conversation when URL is /chat/ (trailing slash)', async () => {
        global.mockContextId = '123';

        render(
            <MemoryRouter initialEntries={['/chat/']}>
                <Routes>
                    <Route path="/chat" element={<ChatPage />} />
                </Routes>
            </MemoryRouter>
        );

        await waitFor(() => {
            expect(mockResetConversation).toHaveBeenCalled();
        });
    });

    describe("the conversation Chat's and Build's links come back to", () => {
        const renderAt = (path: string) => render(
            <MemoryRouter initialEntries={[path]}>
                <Routes>
                    <Route path="/chat" element={<ChatPage />} />
                    <Route path="/chat/:conversationId" element={<ChatPage />} />
                    <Route path="/build" element={<ChatPage />} />
                    <Route path="/build/:conversationId" element={<ChatPage />} />
                </Routes>
            </MemoryRouter>
        );
        const remembered = (space: string) => sessionStorage.getItem(`unbiase:lastConversationPath:${space}`);

        test.each([
            ['chat', '/chat/123'],
            ['build', '/build/123'],
        ])('a %s conversation loaded on its page is remembered for that space', (space, path) => {
            global.mockContextId = '123';
            global.mockContextSpace = space as 'chat' | 'build';
            renderAt(path);

            expect(remembered(space)).toBe(path);
            expect(remembered(space === 'chat' ? 'build' : 'chat')).toBeNull();
        });

        test('not before it has loaded', () => {
            global.mockContextId = '999';
            global.mockContextSpace = 'chat';
            renderAt('/chat/123');

            expect(remembered('chat')).toBeNull();
        });

        test("a build conversation shown under /chat isn't Chat's", () => {
            global.mockContextId = '123';
            global.mockContextSpace = 'build';
            renderAt('/chat/123');

            expect(remembered('chat')).toBeNull();
            expect(remembered('build')).toBeNull();
        });

        test.each([
            ['chat', '/chat'],
            ['chat', '/chat/'],
            ['build', '/build'],
        ])("the bare page is a new chat: %s's is forgotten, the other space's kept", (space, path) => {
            sessionStorage.setItem('unbiase:lastConversationPath:chat', '/chat/c-1');
            sessionStorage.setItem('unbiase:lastConversationPath:build', '/build/b-1');
            renderAt(path);

            expect(remembered(space)).toBeNull();
            const other = space === 'chat' ? 'build' : 'chat';
            expect(remembered(other)).toBe(other === 'chat' ? '/chat/c-1' : '/build/b-1');
        });
    });

    describe('on Build', () => {
        const renderBuild = (path = '/build') => render(
            <MemoryRouter initialEntries={[path]}>
                <Routes>
                    <Route path="/build" element={<ChatPage />} />
                    <Route path="/build/:conversationId" element={<ChatPage />} />
                </Routes>
            </MemoryRouter>
        );

        test('the same four sections as Chat', () => {
            renderBuild();

            expect(screen.getByTestId('navbar')).toBeInTheDocument();
            expect(screen.getByTestId('chat-sidebar')).toBeInTheDocument();
            expect(screen.getByTestId('ai-settings-dock')).toBeInTheDocument();
            const main = screen.getByRole('main');
            expect(main).toContainElement(screen.getByTestId('conversation-header'));
            expect(main).toContainElement(screen.getByTestId('center-section'));
        });

        test.each(['/build', '/build/'])('the bare %s resets the open conversation', async (path) => {
            global.mockContextId = '123';
            renderBuild(path);

            await waitFor(() => expect(mockResetConversation).toHaveBeenCalled());
        });

        test('a conversation under /build loads', async () => {
            renderBuild('/build/456');

            await waitFor(() => expect(mockLoadConversation).toHaveBeenCalledWith('456'));
            expect(mockResetConversation).not.toHaveBeenCalled();
        });
    });

    test('Does NOT load conversation if routeId does not match location pathname (prevent race condition)', async () => {
        global.mockContextId = null;

        // Mock hooks to simulate mismatch
        // Route ID says '123', but Pathname is '/chat/456'
        mockUseParams.mockReturnValue({ conversationId: '123' });
        mockUseLocation.mockReturnValue({ pathname: '/chat/456' });
        mockUseNavigate.mockReturnValue(jest.fn());

        render(
            <ChatPage />
        );

        await waitFor(() => {
            // Just wait a tick to ensure effect runs
            expect(mockLoadConversation).not.toHaveBeenCalled();
        });
    });
});

// Helper for dynamic mocking
declare global {
    var mockContextId: string | null;
    var mockContextSpace: 'chat' | 'build' | null;
}
