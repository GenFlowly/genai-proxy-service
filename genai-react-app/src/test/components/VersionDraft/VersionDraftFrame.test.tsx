import React from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import VersionDraftFrame from '../../../components/VersionDraft/VersionDraftFrame'
import { VersionedDraft } from '../../../hooks/useVersionedDraft'

const mockShowToast = jest.fn()
jest.mock('../../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }))

interface Snapshot {
    text: string
}

function stubDraft(overrides: Partial<VersionedDraft<Snapshot>> = {}): VersionedDraft<Snapshot> {
    return {
        id: 'MEM#1',
        snapshot: { text: 'Prefers bullet points.' },
        update: jest.fn(),
        changed: true,
        draftBase: 4,
        rebaseable: false,
        stale: false,
        publishedVersion: 4,
        error: null,
        status: 'saved',
        hasDraft: true,
        canDiscard: true,
        replacing: null,
        replaceDraft: jest.fn(),
        keepDraft: jest.fn(),
        committing: false,
        commit: jest.fn().mockResolvedValue(5),
        commitFailure: null,
        discard: jest.fn().mockResolvedValue('discarded'),
        ...overrides,
    }
}

function renderFrame(draft: VersionedDraft<Snapshot>, props: Partial<React.ComponentProps<typeof VersionDraftFrame>> = {}) {
    const handlers = { onClose: jest.fn(), onCommitted: jest.fn(), onShowHistory: jest.fn() }
    render(
        <VersionDraftFrame draft={draft} {...handlers} {...props} data-testid="frame">
            <textarea data-testid="fields" defaultValue={draft.snapshot?.text} />
        </VersionDraftFrame>,
    )
    return handlers
}

afterEach(() => jest.restoreAllMocks())

describe('VersionDraftFrame', () => {
    test('renders the shared bar above the fields, with the draft, its autosave and History', async () => {
        const { onShowHistory } = renderFrame(stubDraft())

        const bar = screen.getByTestId('frame-commit-bar')
        expect(bar.compareDocumentPosition(screen.getByTestId('fields')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(screen.getByTestId('frame-version')).toHaveTextContent('Draft · changes since v4')
        expect(screen.getByTestId('frame-draft-status')).toHaveTextContent('Draft saved')
        expect(screen.getByTestId('frame-commit')).toBeEnabled()
        expect(screen.queryByTestId('frame-commit-panel')).not.toBeInTheDocument()
        expect(screen.queryByPlaceholderText('What changed? (optional)')).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument()

        await userEvent.click(screen.getByTestId('frame-history'))
        expect(onShowHistory).toHaveBeenCalled()
    })

    test('the committed version with no changes, and no History without a place to show it', () => {
        renderFrame(stubDraft({ changed: false, hasDraft: false, status: null }), { onShowHistory: undefined })

        expect(screen.getByTestId('frame-version')).toHaveTextContent(/^v4$/)
        expect(screen.getByTestId('frame-commit')).toBeDisabled()
        expect(screen.queryByTestId('frame-history')).not.toBeInTheDocument()
    })

    test('Discard draft is a danger item in the ⋯ menu and asks first', async () => {
        const draft = stubDraft()
        renderFrame(draft)

        await userEvent.click(screen.getByTestId('frame-more'))
        const menu = screen.getByTestId('frame-more-menu')
        expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Close editor', 'Discard draft'])
        expect(screen.getByTestId('frame-discard').className).toMatch(/itemDanger/)
        expect(screen.getByTestId('frame-close').className).not.toMatch(/itemDanger/)
        await userEvent.click(screen.getByTestId('frame-discard'))
        expect(screen.getByTestId('frame-discard-confirm')).toHaveTextContent('Discard your draft? Its changes are lost.')
        expect(screen.getByRole('heading', { name: 'Discard draft' })).toBeInTheDocument()
        await userEvent.click(screen.getByTestId('frame-discard-confirm-cancel'))
        expect(screen.queryByTestId('frame-discard-confirm')).not.toBeInTheDocument()
        expect(draft.discard).not.toHaveBeenCalled()

        await userEvent.click(screen.getByTestId('frame-more'))
        await userEvent.click(screen.getByTestId('frame-discard'))
        await userEvent.click(screen.getByTestId('frame-discard-confirm-confirm'))
        await waitFor(() => expect(draft.discard).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(screen.queryByTestId('frame-discard-confirm')).not.toBeInTheDocument())
    })

    test('a draft saved somewhere else opens instead of going, and the person hears it', async () => {
        renderFrame(stubDraft({ discard: jest.fn().mockResolvedValue('savedElsewhere') }))
        await userEvent.click(screen.getByTestId('frame-more'))
        await userEvent.click(screen.getByTestId('frame-discard'))
        await userEvent.click(screen.getByTestId('frame-discard-confirm-confirm'))
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('What you typed here is discarded. This is your draft as it was saved somewhere else.'))
        expect(screen.queryByTestId('frame-discard-confirm')).not.toBeInTheDocument()
    })

    test('without a draft the menu holds only Close editor, which keeps the draft and leaves', async () => {
        const draft = stubDraft({ changed: false, hasDraft: false, canDiscard: false })
        const { onClose } = renderFrame(draft)

        await userEvent.click(screen.getByTestId('frame-more'))
        expect(screen.queryByTestId('frame-discard')).not.toBeInTheDocument()
        await userEvent.click(screen.getByTestId('frame-close'))
        expect(onClose).toHaveBeenCalled()
        expect(draft.discard).not.toHaveBeenCalled()
    })

    test('while a commit runs, Close editor and Discard draft wait for it', async () => {
        const draft = stubDraft({ committing: true })
        const { onClose } = renderFrame(draft)

        await userEvent.click(screen.getByTestId('frame-more'))
        await userEvent.click(screen.getByTestId('frame-close'))
        await userEvent.click(screen.getByTestId('frame-more'))
        await userEvent.click(screen.getByTestId('frame-discard'))

        expect(onClose).not.toHaveBeenCalled()
        expect(screen.queryByTestId('frame-discard-confirm')).not.toBeInTheDocument()
        expect(draft.discard).not.toHaveBeenCalled()
    })

    test('commit through the bar: Commit opens the strip, its Commit sends the message', async () => {
        const draft = stubDraft()
        const { onCommitted } = renderFrame(draft)

        await userEvent.click(screen.getByTestId('frame-commit'))
        const strip = screen.getByTestId('frame-commit-panel')
        expect(strip).toHaveTextContent('Commit makes your draft v5')
        expect(screen.getByTestId('frame-commit-bar').compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        await userEvent.type(screen.getByTestId('frame-commit-message'), 'Bullets')
        await userEvent.click(screen.getByTestId('frame-commit-confirm'))

        expect(draft.commit).toHaveBeenCalledWith('Bullets')
        await waitFor(() => expect(onCommitted).toHaveBeenCalledWith(5))
    })

    test('a refused commit keeps the editor and shows the error', async () => {
        const draft = stubDraft({ commit: jest.fn().mockResolvedValue(null), error: "Couldn't commit your draft. Try again." })
        const { onCommitted } = renderFrame(draft)

        expect(screen.getByRole('alert')).toHaveTextContent("Couldn't commit your draft. Try again.")
        await userEvent.click(screen.getByTestId('frame-commit'))
        await userEvent.click(screen.getByTestId('frame-commit-confirm'))

        await waitFor(() => expect(draft.commit).toHaveBeenCalledWith(''))
        expect(onCommitted).not.toHaveBeenCalled()
    })

    test('Commit waits for a valid draft on the latest version', () => {
        const { unmount } = render(
            <VersionDraftFrame draft={stubDraft()} invalid onClose={jest.fn()} onCommitted={jest.fn()} data-testid="frame">
                <span />
            </VersionDraftFrame>,
        )
        expect(screen.getByTestId('frame-commit')).toBeDisabled()
        unmount()

        renderFrame(stubDraft({ stale: true, draftBase: 2, publishedVersion: 4 }))
        expect(screen.getByTestId('frame-version')).toHaveTextContent('Draft · changes since v2')
        expect(screen.getByTestId('frame-commit')).toBeDisabled()
    })

    test('the replace notice asks before an older version replaces your draft', async () => {
        const draft = stubDraft({ replacing: { version: 1, rev: 3 } })
        renderFrame(draft)

        expect(screen.getByTestId('frame-replace')).toHaveTextContent('You have a draft. Replace it with v1?')
        await userEvent.click(screen.getByRole('button', { name: 'Replace' }))
        expect(draft.replaceDraft).toHaveBeenCalled()
        await userEvent.click(screen.getByRole('button', { name: 'Keep my draft' }))
        expect(draft.keepDraft).toHaveBeenCalled()
    })

    test('waits for the draft before showing anything', () => {
        renderFrame(stubDraft({ snapshot: null }))

        expect(screen.getByText('Loading…')).toBeInTheDocument()
        expect(screen.queryByTestId('frame-commit-bar')).not.toBeInTheDocument()
        expect(screen.queryByTestId('fields')).not.toBeInTheDocument()
    })
})
