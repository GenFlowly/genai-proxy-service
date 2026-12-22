import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import '@testing-library/jest-dom'
import { MemoryRouter } from 'react-router'
import ChatMenuContent from '../../../../components/widgets/ConversationHeader/ChatMenuContent'

const mockNavigate = jest.fn()
jest.mock('react-router', () => ({
    ...jest.requireActual('react-router'),
    useNavigate: () => mockNavigate,
}))
jest.mock('../../../../components/widgets/ConversationHistoryWidget/ConversationHistoryComponent', () => ({
    __esModule: true,
    default: ({ menu }: { menu: boolean }) => <div data-testid="history">{String(menu)}</div>,
}))
jest.mock('../../../../components/widgets/MobileMenuBody/MenuSearchResults', () => ({
    __esModule: true,
    default: ({ query, types, space, onSelect }: any) => (
        <button data-testid="result" onClick={() => onSelect({ key: 'conv-1' })}>
            {query} {types.join(',')} {space}
        </button>
    ),
}))

describe('ChatMenuContent', () => {
    test('shows history until there is a query, then conversation results', () => {
        const onClose = jest.fn()
        render(<MemoryRouter initialEntries={['/chat']}><ChatMenuContent onClose={onClose} /></MemoryRouter>)

        expect(screen.getByTestId('history')).toHaveTextContent('true')
        expect(screen.queryByTestId('result')).not.toBeInTheDocument()

        fireEvent.change(screen.getByTestId('mobile-menu-search'), { target: { value: 'tax' } })
        expect(screen.getByTestId('result')).toHaveTextContent('tax conversation chat')

        fireEvent.click(screen.getByTestId('result'))
        expect(mockNavigate).toHaveBeenCalledWith('/chat/conv-1')
        expect(onClose).toHaveBeenCalled()
    })

    test("on Build, searches Build's conversations and opens them there", () => {
        render(<MemoryRouter initialEntries={['/build']}><ChatMenuContent onClose={jest.fn()} /></MemoryRouter>)

        fireEvent.change(screen.getByTestId('mobile-menu-search'), { target: { value: 'tax' } })
        expect(screen.getByTestId('result')).toHaveTextContent('tax conversation build')

        fireEvent.click(screen.getByTestId('result'))
        expect(mockNavigate).toHaveBeenCalledWith('/build/conv-1')
    })
})
