import type { Block, NewPartBlock } from '@genflowly/component-library'
import { blocksOf, InstructionResponse } from '../../models/instruction.models'

/** An instruction as its draft keeps it (the contract's draft snapshot). */
export interface InstructionSnapshot {
    name: string
    blocks: Block[]
}

export const EMPTY_SNAPSHOT: InstructionSnapshot = { name: '', blocks: [] }

/** The published instruction as a snapshot; a new one is empty. */
export function snapshotOf(instruction: InstructionResponse | undefined): InstructionSnapshot {
    if (!instruction || instruction.version === 0) return EMPTY_SNAPSHOT
    return { name: instruction.name, blocks: blocksOf(instruction) }
}

function sameBlock(a: Block, b: Block): boolean {
    if (a.type === 'text' && b.type === 'text') return a.text === b.text
    if (a.type === 'part' && b.type === 'part') return a.partId === b.partId && a.version === b.version
    if (a.type === 'newpart' && b.type === 'newpart') return a.name === b.name && a.text === b.text
    return false
}

export function sameBlocks(a: readonly Block[], b: readonly Block[]): boolean {
    return a.length === b.length && a.every((block, index) => sameBlock(block, b[index]))
}

export function sameSnapshot(a: InstructionSnapshot, b: InstructionSnapshot): boolean {
    return a.name === b.name && sameBlocks(a.blocks, b.blocks)
}

/** Nothing written yet: no name, no text, no box. */
export function isBlankSnapshot(snapshot: InstructionSnapshot): boolean {
    return !snapshot.name.trim() && snapshot.blocks.every(block => block.type === 'text' && !block.text.trim())
}

export const partBlockCount = (blocks: readonly Block[]): number => blocks.filter(block => block.type !== 'text').length

/** New-part boxes that still lack a name or text: a commit waits for them. */
export function emptyNewParts(blocks: readonly Block[]): NewPartBlock[] {
    return blocks.filter((block): block is NewPartBlock =>
        block.type === 'newpart' && (!block.name.trim() || !block.text.trim()))
}

const proseOf = (blocks: readonly Block[]) =>
    blocks.flatMap(block => (block.type === 'text' ? [block.text] : [])).join(' ').replace(/\s+/g, ' ').trim()

const modeOf = (version: number | null) => (version === null ? 'latest' : String(version))

/**
 * How many things a draft changed, as a person counts them: the name, the
 * text (however many places), and each part added, removed, pinned or
 * followed. A box moved or a blank line added still counts as one.
 */
export function countChanges(published: InstructionSnapshot, draft: InstructionSnapshot): number {
    if (sameSnapshot(published, draft)) return 0
    let changes = published.name === draft.name ? 0 : 1
    if (proseOf(published.blocks) !== proseOf(draft.blocks)) changes += 1
    const parts = (blocks: readonly Block[]) => new Map(blocks.flatMap(block =>
        block.type === 'part' ? [[block.partId, modeOf(block.version)] as const] : []))
    const before = parts(published.blocks)
    const after = parts(draft.blocks)
    before.forEach((mode, partId) => {
        if (after.get(partId) !== mode) changes += 1
    })
    after.forEach((_mode, partId) => {
        if (!before.has(partId)) changes += 1
    })
    changes += draft.blocks.filter(block => block.type === 'newpart').length
    return Math.max(1, changes)
}

// A part's name, made from the first line of the text it holds, is at most this long.
const NAME_FROM_TEXT_CHARS = 60

/**
 * A part's name from the text it's made of: its first line, without the
 * heading marks people use in a prompt ("# ", a trailing " -" or ":").
 */
export function nameFromText(text: string): string {
    const line = text.split('\n').map(item => item.trim()).find(Boolean) ?? ''
    const bare = line.replace(/^#+\s*/, '').replace(/\s*(-|:)$/, '').trim()
    if (bare.length <= NAME_FROM_TEXT_CHARS) return bare
    const cut = bare.slice(0, NAME_FROM_TEXT_CHARS)
    const space = cut.lastIndexOf(' ')
    return (space > NAME_FROM_TEXT_CHARS / 2 ? cut.slice(0, space) : cut).trim()
}
