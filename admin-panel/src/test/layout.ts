/**
 * The box an absolutely positioned [element] is laid out against, and whose scrolling it takes
 * part in: its nearest ancestor with a position other than static. jsdom computes styles only
 * from the stylesheets the tests process (vite.config.ts `test.css`), so null means none of
 * those positions an ancestor.
 */
export function positionedAncestor(element: Element): HTMLElement | null {
    for (let node = element.parentElement; node; node = node.parentElement) {
        if (getComputedStyle(node).position !== 'static') return node
    }
    return null
}
