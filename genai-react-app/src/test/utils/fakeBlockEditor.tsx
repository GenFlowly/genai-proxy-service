import React, { forwardRef, useImperativeHandle, useRef } from 'react'
import type {
    Block,
    BlockEditorHandle,
    BlockEditorPartApi,
    BlockEditorProps,
    BoxBlock,
} from '@genflowly/component-library'

/**
 * A stand-in for the library's BlockEditor in jsdom: the published bundle
 * can't construct CodeMirror's box widget there. It keeps the same contract:
 * blocks in, blocks out (adjacent text merged, empty text dropped, a box
 * keeps its block object), boxes drawn through renderPart with an api, a
 * `/` at the start of a word reported through onSlash, and the handle.
 *
 * Each text block is a textarea (`<testid>-text-<index>`). `fakeSelect`
 * selects text in a text block, as a drag would, for "Make this a part".
 */

interface FakeSelection {
    index: number
    from: number
    to: number
}

let selection: FakeSelection | null = null
let latestProps: BlockEditorProps | null = null
let latestBlocks: Block[] = []

const SLASH = /(^|\s)\/([^\s/]*)$/

// Each box keeps a key across updates, as the real editor's document does.
const keys = new WeakMap<BoxBlock, number>()
let nextKey = 0
const keyOf = (box: BoxBlock): number => {
    if (!keys.has(box)) keys.set(box, nextKey++)
    return keys.get(box)!
}
const indexOfKey = (key: number): number =>
    latestBlocks.findIndex(block => block.type !== 'text' && keyOf(block) === key)

function normalize(blocks: Block[]): Block[] {
    const out: Block[] = []
    for (const block of blocks) {
        const last = out[out.length - 1]
        if (block.type === 'text') {
            if (!block.text) continue
            if (last?.type === 'text') out[out.length - 1] = { type: 'text', text: `${last.text}\n\n${block.text}` }
            else out.push(block)
        } else {
            out.push(block)
        }
    }
    return out
}

function emit(next: Block[]): Block[] {
    const blocks = normalize(next)
    latestBlocks = blocks
    latestProps?.onChange(blocks)
    return blocks
}

/** Selects text in the text block at `index`, as the editor reports a selection. */
export function fakeSelect(index: number, text: string): void {
    const block = latestBlocks[index]
    if (!block || block.type !== 'text') throw new Error(`no text block at ${index}`)
    const from = block.text.indexOf(text)
    if (from < 0) throw new Error(`"${text}" isn't in block ${index}`)
    selection = { index, from, to: from + text.length }
    const rect = { top: 100, bottom: 120, left: 40, right: 240, width: 200, height: 20, x: 40, y: 100, toJSON: () => ({}) } as DOMRect
    latestProps?.onSelectionChange?.({ from: 0, to: text.length } as never, text, rect)
}

/** The blocks the editor emitted last. */
export const fakeBlocks = (): Block[] => latestBlocks

const FakeBlockEditor = forwardRef<BlockEditorHandle, BlockEditorProps>(function FakeBlockEditor(props, ref) {
    latestProps = props
    latestBlocks = props.value
    const slashAt = useRef<number | null>(null)

    const apiFor = (box: BoxBlock): BlockEditorPartApi => {
        const key = keyOf(box)
        const replace = (make: (index: number) => Block[]) => {
            const index = indexOfKey(key)
            if (index < 0) return
            const blocks = [...latestBlocks]
            blocks.splice(index, 1, ...make(index))
            emit(blocks)
        }
        return {
            update: next => replace(() => {
                keys.set(next, key)
                return [next]
            }),
            replaceWithText: text => replace(() => [{ type: 'text', text }]),
            remove: () => replace(() => []),
            focusAfter: () => {},
        }
    }

    const insertAt = (position: number, block: BoxBlock): number => {
        const blocks = [...latestBlocks]
        blocks.splice(position, 0, block)
        const emitted = emit(blocks)
        return emitted.indexOf(block)
    }

    useImperativeHandle(ref, () => ({
        insertPartAt: (_at, block) => insertAt(latestBlocks.length, block),
        replaceSelectionWithPart: block => {
            const chosen = selection
            selection = null
            if (!chosen) return null
            const source = latestBlocks[chosen.index]
            if (!source || source.type !== 'text') return null
            const selected = source.text.slice(chosen.from, chosen.to)
            const before = source.text.slice(0, chosen.from).replace(/\s+$/, '')
            const after = source.text.slice(chosen.to).replace(/^\s+/, '')
            const blocks = [...latestBlocks]
            blocks.splice(chosen.index, 1,
                ...(before ? [{ type: 'text' as const, text: before }] : []),
                block,
                ...(after ? [{ type: 'text' as const, text: after }] : []))
            emit(blocks)
            return selected
        },
        completeSlash: block => {
            const index = slashAt.current
            if (index == null) return null
            slashAt.current = null
            const source = latestBlocks[index]
            if (!source || source.type !== 'text') return null
            const text = source.text.replace(SLASH, '$1').replace(/\s+$/, '')
            const blocks = [...latestBlocks]
            blocks.splice(index, 1, ...(text ? [{ type: 'text' as const, text }] : []), block)
            const emitted = emit(blocks)
            return emitted.indexOf(block)
        },
        cancelSlash: () => {
            slashAt.current = null
        },
        partApi: index => {
            const block = latestBlocks[index]
            return block && block.type !== 'text' ? apiFor(block) : null
        },
        focus: () => {},
        wordCount: () => latestBlocks.reduce((sum, block) => {
            const text = block.type === 'text' ? block.text : props.partText?.(block) ?? (block.type === 'newpart' ? block.text : '')
            return sum + text.split(/\s+/).filter(word => /[A-Za-z0-9]/.test(word)).length
        }, 0),
        view: () => null,
    }))

    const testId = props['data-testid'] ?? 'block-editor'
    const blocks = props.value.length ? props.value : [{ type: 'text' as const, text: '' }]
    return (
        <div data-testid={testId} aria-label={props.labels?.editor}>
            {blocks.map((block, index) => block.type === 'text' ? (
                <textarea
                    key={`t${index}`}
                    data-testid={`${testId}-text-${index}`}
                    value={block.text}
                    placeholder={props.value.length ? undefined : props.placeholder}
                    readOnly={props.readOnly}
                    onChange={event => {
                        const text = event.target.value
                        const next = [...props.value]
                        if (props.value.length) next[index] = { type: 'text', text }
                        else next.push({ type: 'text', text })
                        emit(next)
                        const match = SLASH.exec(text)
                        if (match && props.onSlash) {
                            slashAt.current = index
                            props.onSlash(match[2], { top: 200, bottom: 220, left: 50, right: 51, width: 1, height: 20, x: 50, y: 200, toJSON: () => ({}) } as DOMRect)
                        } else if (slashAt.current === index) {
                            slashAt.current = null
                            props.onSlashCancel?.()
                        }
                    }}
                />
            ) : (
                <div key={`b${index}`} data-testid={`${testId}-box-${index}`}>
                    {props.renderPart(block, index, apiFor(block))}
                </div>
            ))}
        </div>
    )
})

export default FakeBlockEditor
