import React from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router';
import { NavbarMenu, NAV_ITEMS, visibleNavItems } from '../../../../components/widgets/NavbarMenuWidget/NavbarMenu';
import { LayoutProvider } from '../../../../context/LayoutContext';
import { rememberConversationPath } from '../../../../hooks/lastConversationPath';
import '@testing-library/jest-dom';

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const MAC_APP = `${CHROME} GenflowlyDesktop/0.1.0 runner/7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f`;

describe('NavbarMenu Component', () => {
    let userAgent: jest.SpyInstance | undefined;
    beforeEach(() => sessionStorage.clear());
    afterEach(() => userAgent?.mockRestore());

    test('renders all navigation items', () => {
        render(
            <MemoryRouter initialEntries={['/']}>
                <LayoutProvider><NavbarMenu /></LayoutProvider>
            </MemoryRouter>
        );

        visibleNavItems().forEach(item => {
            const linkElement = screen.getByTestId(`navbar-item-${item.id}`);
            expect(linkElement).toBeInTheDocument();
            expect(linkElement).toHaveTextContent(item.label);
            expect(linkElement).toHaveAttribute('href', item.path);
        });
    });

    test('in the Mac app, Build follows Chat and is active under /build', () => {
        userAgent = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(MAC_APP);
        render(
            <MemoryRouter initialEntries={['/build/abc']}>
                <LayoutProvider><NavbarMenu /></LayoutProvider>
            </MemoryRouter>
        );

        const ids = screen.getAllByRole('link').map(link => link.getAttribute('data-testid'));
        expect(ids.slice(0, 2)).toEqual(['navbar-item-chat', 'navbar-item-build']);
        expect(screen.getByTestId('navbar-item-build')).toHaveAttribute('href', '/build');
        expect(screen.getByTestId('navbar-item-build').className).toMatch(/activeNavLink/);
        expect(screen.getByTestId('navbar-item-chat').className).not.toMatch(/activeNavLink/);
    });

    test('in a browser, there is no Build', () => {
        userAgent = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(CHROME);
        render(
            <MemoryRouter initialEntries={['/chat']}>
                <LayoutProvider><NavbarMenu /></LayoutProvider>
            </MemoryRouter>
        );

        expect(screen.queryByTestId('navbar-item-build')).not.toBeInTheDocument();
        expect(screen.getByTestId('navbar-item-chat')).toBeInTheDocument();
    });

    test('visibleNavItems keeps Build for the Mac app only', () => {
        expect(visibleNavItems(MAC_APP).map(item => item.id)).toEqual(NAV_ITEMS.map(item => item.id));
        expect(visibleNavItems(CHROME).map(item => item.id)).toEqual(['chat', 'memory', 'agents', 'instructions']);
    });

    test('applies active class to current route', () => {
        render(
            <MemoryRouter initialEntries={['/memory']}>
                <LayoutProvider><NavbarMenu /></LayoutProvider>
            </MemoryRouter>
        );

        const memoryLink = screen.getByTestId('navbar-item-memory');
        expect(memoryLink.className).toMatch(/activeNavLink/);

        const chatLink = screen.getByTestId('navbar-item-chat');
        expect(chatLink.className).not.toMatch(/activeNavLink/);
    });

    test('navigates to correct route on click', async () => {
        const LocationDisplay = () => {
            const location = useLocation();
            return <div data-testid="location-display">{location.pathname}</div>;
        };

        render(
            <MemoryRouter initialEntries={['/chat']}>
                <LayoutProvider><NavbarMenu /></LayoutProvider>
                <Routes>
                    <Route path="*" element={<LocationDisplay />} />
                </Routes>
            </MemoryRouter>
        );

        // Verify initial route
        expect(screen.getByTestId('location-display')).toHaveTextContent('/');

        // Click Memory link
        const memoryLink = screen.getByTestId('navbar-item-memory');
        await userEvent.click(memoryLink);

        // Verify route changed
        expect(screen.getByTestId('location-display')).toHaveTextContent('/memory');

        // Active class should have updated
        expect(memoryLink.className).toMatch(/activeNavLink/);
    });

    test('every link collapses the left sidebar, Memory included', async () => {
        const SidebarProbe = () => {
            const { useLayout } = require('../../../../context/LayoutContext');
            const { isLeftSidebarExpanded } = useLayout();
            return <div data-testid="sidebar-state">{isLeftSidebarExpanded ? 'EXPANDED' : 'COLLAPSED'}</div>;
        };

        render(
            <MemoryRouter initialEntries={['/memory']}>
                <LayoutProvider>
                    <NavbarMenu />
                    <SidebarProbe />
                </LayoutProvider>
            </MemoryRouter>
        );

        // The Memory page draws its own sidebar, so no link leaves the layout's open
        await userEvent.click(screen.getByTestId('navbar-item-memory'));
        expect(screen.getByTestId('sidebar-state')).toHaveTextContent('COLLAPSED');

        await userEvent.click(screen.getByTestId('navbar-item-chat'));
        expect(screen.getByTestId('sidebar-state')).toHaveTextContent('COLLAPSED');
    });

    describe('Chat and Build go back to the conversation last open there', () => {
        const LocationDisplay = () => <div data-testid="location-display">{useLocation().pathname}</div>;
        const renderAt = (path: string) => render(
            <MemoryRouter initialEntries={[path]}>
                <LayoutProvider><NavbarMenu /></LayoutProvider>
                <Routes>
                    <Route path="*" element={<LocationDisplay />} />
                </Routes>
            </MemoryRouter>
        );

        beforeEach(() => {
            userAgent = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(MAC_APP);
        });

        test('each to its own space, the other items to their pages', () => {
            rememberConversationPath('chat', 'c-1');
            rememberConversationPath('build', 'b-1');
            renderAt('/memory');

            expect(screen.getByTestId('navbar-item-chat')).toHaveAttribute('href', '/chat/c-1');
            expect(screen.getByTestId('navbar-item-build')).toHaveAttribute('href', '/build/b-1');
            expect(screen.getByTestId('navbar-item-memory')).toHaveAttribute('href', '/memory');
        });

        test('with none remembered, the bare page', () => {
            rememberConversationPath('build', 'b-1');
            renderAt('/build/b-1');

            expect(screen.getByTestId('navbar-item-chat')).toHaveAttribute('href', '/chat');
            expect(screen.getByTestId('navbar-item-build')).toHaveAttribute('href', '/build/b-1');
        });

        test('follows the conversation as it changes, still active on its own page', async () => {
            rememberConversationPath('build', 'b-1');
            renderAt('/chat/c-2');
            act(() => rememberConversationPath('chat', 'c-2'));

            expect(screen.getByTestId('navbar-item-chat')).toHaveAttribute('href', '/chat/c-2');
            expect(screen.getByTestId('navbar-item-chat').className).toMatch(/activeNavLink/);

            await userEvent.click(screen.getByTestId('navbar-item-build'));
            expect(screen.getByTestId('location-display')).toHaveTextContent('/build/b-1');
            expect(screen.getByTestId('navbar-item-build').className).toMatch(/activeNavLink/);
            expect(screen.getByTestId('navbar-item-chat').className).not.toMatch(/activeNavLink/);
        });
    });
});
