import { act } from '@testing-library/react'

/** The parts of CodeMirror's EditorView a test drives. */
interface EditorViewLike {
    state: {
        doc: { toString(): string; length: number }
        selection: { main: { from: number; to: number; head: number } }
        readOnly: boolean
    }
    dispatch(spec: { changes?: { from: number; to?: number; insert: string }; selection?: { anchor: number; head?: number }; userEvent?: string }): void
}

/**
 * The EditorView behind the CodeMirror editor inside `root` (the element
 * with that test id, or the document). CodeMirror keeps it on its content
 * element; the library bundles CodeMirror, so EditorView.findFromDOM isn't
 * reachable from here.
 */
export function editorView(root: Element | Document = document): EditorViewLike {
    const content = root.querySelector('.cm-content') as (Element & { cmTile?: { view?: EditorViewLike } }) | null
    const view = content?.cmTile?.view
    if (!view) throw new Error('No CodeMirror editor here')
    return view
}

/** Where typing goes: the end of the document, a position, or just after some text in it. */
export type TypeAt = 'end' | number | { after: string }

function position(view: EditorViewLike, at: TypeAt): number {
    const doc = view.state.doc.toString()
    if (at === 'end') return doc.length
    if (typeof at === 'number') return at
    const index = doc.indexOf(at.after)
    if (index < 0) throw new Error(`"${at.after}" isn't in the editor`)
    return index + at.after.length
}

/** Types [text] one character per transaction, as a person does, so the `/` trigger sees it. */
export function typeInEditor(view: EditorViewLike, text: string, at: TypeAt = 'end'): void {
    let cursor = position(view, at)
    for (const character of text) {
        act(() => {
            view.dispatch({ changes: { from: cursor, insert: character }, selection: { anchor: cursor + 1 }, userEvent: 'input.type' })
        })
        cursor += 1
    }
}

/** Deletes everything in the editor. */
export function clearEditor(view: EditorViewLike): void {
    act(() => {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '' }, selection: { anchor: 0 }, userEvent: 'delete' })
    })
}

/** Selects [text] in the editor, as a drag would. */
export function selectInEditor(view: EditorViewLike, text: string): void {
    const from = view.state.doc.toString().indexOf(text)
    if (from < 0) throw new Error(`"${text}" isn't in the editor`)
    act(() => {
        view.dispatch({ selection: { anchor: from, head: from + text.length } })
    })
}
