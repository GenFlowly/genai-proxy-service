import { renderHook } from '@testing-library/react';
import { pageTitle, useDocumentTitle } from '../../hooks/useDocumentTitle';

describe('pageTitle', () => {
    test('names what the page shows, most specific first, then the app', () => {
        expect(pageTitle(['Smart Assistant', 'Instructions'])).toBe('Smart Assistant | Instructions | Unbiase AI');
        expect(pageTitle([])).toBe('Unbiase AI');
    });

    test('leaves out blank parts and repeats, ignoring case', () => {
        expect(pageTitle([undefined, ' ', 'Memory', null, 'memory'])).toBe('Memory | Unbiase AI');
        expect(pageTitle(['Unbiase AI'])).toBe('Unbiase AI');
    });

    test('folds whitespace and cuts a long part short', () => {
        const text = 'Prefers the assistant to ask which neighborhood they are staying in\nbefore suggesting places';
        expect(pageTitle([text, 'Memory'])).toBe(
            'Prefers the assistant to ask which neighborhood they are st… | Memory | Unbiase AI',
        );
    });
});

describe('useDocumentTitle', () => {
    test('sets the tab title, and changes it when the page shows something else', () => {
        const { rerender } = renderHook(({ name }) => useDocumentTitle([name, 'Agents']), {
            initialProps: { name: undefined as string | undefined },
        });
        expect(document.title).toBe('Agents | Unbiase AI');

        rerender({ name: 'Claim comparison' });
        expect(document.title).toBe('Claim comparison | Agents | Unbiase AI');
    });
});
