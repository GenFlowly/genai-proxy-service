export interface DiffLine {
    text: string
    kind: 'same' | 'ins' | 'del'
}

// Past this many line pairs the table is too big to build on every render; the diff falls back
// to one changed block between the common first and last lines.
const MAX_CELLS = 400_000

function edgeDiff(a: string[], b: string[]): DiffLine[] {
    let start = 0
    while (start < a.length && start < b.length && a[start] === b[start]) start++
    let end = 0
    while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
    return [
        ...a.slice(0, start).map((text) => ({ text, kind: 'same' as const })),
        ...a.slice(start, a.length - end).map((text) => ({ text, kind: 'del' as const })),
        ...b.slice(start, b.length - end).map((text) => ({ text, kind: 'ins' as const })),
        ...a.slice(a.length - end).map((text) => ({ text, kind: 'same' as const })),
    ]
}

/** The lines removed from [before] and added in [after], in reading order: two versions' spec text compared. */
export function lineDiff(before: string, after: string): DiffLine[] {
    const a = before.split('\n')
    const b = after.split('\n')
    if (a.length * b.length > MAX_CELLS) return edgeDiff(a, b)
    const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
        }
    }
    const lines: DiffLine[] = []
    let i = 0
    let j = 0
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            lines.push({ text: a[i], kind: 'same' })
            i++
            j++
        } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
            lines.push({ text: a[i++], kind: 'del' })
        } else {
            lines.push({ text: b[j++], kind: 'ins' })
        }
    }
    while (i < a.length) lines.push({ text: a[i++], kind: 'del' })
    while (j < b.length) lines.push({ text: b[j++], kind: 'ins' })
    return lines
}
