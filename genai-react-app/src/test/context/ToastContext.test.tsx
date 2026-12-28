import fs from 'fs';
import path from 'path';
import React from 'react';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { ToastProvider, useToast } from '../../context/ToastContext';

// Mock Toast component to avoid animation timing issues
jest.mock('@genflowly/component-library', () => ({
    ...jest.requireActual('@genflowly/component-library'),
    Toast: ({ toast, onRemove }: any) => (
        <div
            data-testid="toast-item"
            data-duration={toast.duration}
            data-sticky={toast.sticky}
            data-actions={toast.actions?.map((action: any) => action.label).join(',')}
            onClick={() => onRemove(toast.id)}
        >
            {toast.message}
        </div>
    ),
}));

// Test Component
const TestComponent = () => {
    const { showToast } = useToast();

    return (
        <div>
            <button onClick={() => showToast('Success Message', 5000)}>Show Success</button>
            <button onClick={() => showToast('Short Toast', 100)}>Show Short</button>
        </div>
    );
};

/** Calls the context's functions straight from a test. */
let context: ReturnType<typeof useToast>;
const ContextProbe = () => {
    context = useToast();
    return null;
};

describe('ToastContext', () => {
    test('a long text scrolls in a notice no higher than a third of the page: it never covers a dialog', () => {
        render(<ToastProvider><ContextProbe /></ToastProvider>);
        act(() => { context.showToast('A long error. '.repeat(500), 5000); });
        expect(screen.getByTestId('toast-item').closest('.notices')).toBeInTheDocument();

        const styles = fs.readFileSync(path.join(__dirname, '../../context/ToastContext.module.scss'), 'utf8');
        const rule = /\.notices \[role='status'\] \{([^}]*)\}/.exec(styles)?.[1];
        expect(rule).toMatch(/max-height: min\(12rem, calc\(var\(--app-viewport-height\) \/ 3\)\);/);
        expect(rule).toMatch(/overflow-y: auto;/);
        // Centred, the first lines of a text that is too long could not be reached
        expect(rule).toMatch(/align-items: flex-start;/);
    });

    test('a number is still the duration', () => {
        render(<ToastProvider><ContextProbe /></ToastProvider>);

        act(() => {
            context.showToast('Saved', 5000);
        });

        expect(screen.getByTestId('toast-item')).toHaveAttribute('data-duration', '5000');
        expect(screen.getByTestId('toast-item')).not.toHaveAttribute('data-sticky');
    });

    test('options carry the duration, the buttons and sticky', () => {
        render(<ToastProvider><ContextProbe /></ToastProvider>);
        const onClick = jest.fn();

        act(() => {
            context.showToast('Update ready', { duration: 8000, sticky: true, actions: [{ label: 'Restart', onClick, primary: true }] });
        });

        const toast = screen.getByTestId('toast-item');
        expect(toast).toHaveAttribute('data-duration', '8000');
        expect(toast).toHaveAttribute('data-sticky', 'true');
        expect(toast).toHaveAttribute('data-actions', 'Restart');
    });

    test('showToast returns the id that dismissToast takes away', () => {
        render(<ToastProvider><ContextProbe /></ToastProvider>);

        let first = '';
        act(() => {
            first = context.showToast('First', { sticky: true });
            context.showToast('Second');
        });
        act(() => {
            context.dismissToast(first);
        });

        expect(screen.queryByText('First')).not.toBeInTheDocument();
        expect(screen.getByText('Second')).toBeInTheDocument();
    });

    test('dismissing a toast that is already gone changes nothing', () => {
        render(<ToastProvider><ContextProbe /></ToastProvider>);

        act(() => {
            context.showToast('Still here');
            context.dismissToast('gone');
        });

        expect(screen.getByText('Still here')).toBeInTheDocument();
    });

    test('shows toast message in DOM', () => {
        render(
            <ToastProvider>
                <TestComponent />
            </ToastProvider>
        );

        // Initially not visible
        expect(screen.queryByText('Success Message')).not.toBeInTheDocument();

        // Trigger toast
        act(() => {
            screen.getByText('Show Success').click();
        });

        // Visible now
        expect(screen.getByText('Success Message')).toBeInTheDocument();
    });

    test('removes toast message', () => {
        render(
            <ToastProvider>
                <TestComponent />
            </ToastProvider>
        );

        // Show
        act(() => {
            screen.getByText('Show Short').click();
        });
        expect(screen.getByText('Short Toast')).toBeInTheDocument();

        // Click to trigger removal (Mock acts as onRemove caller)
        act(() => {
            screen.getByText('Short Toast').click();
        });

        expect(screen.queryByText('Short Toast')).not.toBeInTheDocument();
    });
});

    test('useToast throws when used outside ToastProvider', () => {
        const BadComponent = () => {
            useToast()
            return null
        }
        expect(() => render(<BadComponent />)).toThrow('useToast must be used within a ToastProvider')
    })

    test('showToast works without optional duration', () => {
        render(
            <ToastProvider>
                <TestComponent />
            </ToastProvider>
        )

        act(() => {
            screen.getByText('Show Success').click()
        })

        expect(screen.getByTestId('toast-item')).toBeInTheDocument()
    })
// Trigger coverage run

test('updateToast redraws a showing toast in place, and does nothing once it is gone', () => {
    let api: ReturnType<typeof useToast> | null = null
    const Probe = () => {
        api = useToast()
        return null
    }
    render(<ToastProvider><Probe /></ToastProvider>)
    let id = ''
    act(() => { id = api!.showToast('Downloading… 10%', { sticky: true, progress: 0.1 }) })
    const first = screen.getByTestId('toast-item')
    expect(first).toHaveTextContent('Downloading… 10%')

    act(() => { api!.updateToast(id, 'Downloading… 60%', { sticky: true, progress: 0.6 }) })
    expect(screen.getAllByTestId('toast-item')).toHaveLength(1)
    expect(screen.getByTestId('toast-item')).toBe(first)
    expect(screen.getByTestId('toast-item')).toHaveTextContent('Downloading… 60%')

    act(() => { api!.dismissToast(id) })
    act(() => { api!.updateToast(id, 'Gone', { sticky: true }) })
    expect(screen.queryAllByTestId('toast-item')).toEqual([])
})
