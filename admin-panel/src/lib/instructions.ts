import { InstructionBlock, InstructionResponse, InstructionSnapshot } from '../models/instructions.models'

/**
 * The instructions this admin account owns, from the latest-only list: the public instructions
 * the panel manages. Shared and public instructions of other accounts are left out.
 */
export function latestOwnedInstructions(instructions: InstructionResponse[] | undefined): InstructionResponse[] {
    const latest = new Map<string, InstructionResponse>()
    for (const instruction of instructions ?? []) {
        if (instruction.role !== 'OWNER') continue
        const known = latest.get(instruction.id)
        if (!known || instruction.version > known.version) latest.set(instruction.id, instruction)
    }
    return Array.from(latest.values())
}

/** The blocks of [instruction]; one text block holding its text when it has none. */
export function blocksOf(instruction: InstructionResponse | InstructionSnapshot): InstructionBlock[] {
    return instruction.blocks ?? [{ type: 'text', text: instruction.instruction ?? '' }]
}

export function hasParts(blocks: InstructionBlock[]): boolean {
    return blocks.some((block) => block.type === 'part')
}

/** How many parts [instruction] places. */
export function partCount(instruction: InstructionResponse): number {
    return blocksOf(instruction).filter((block) => block.type === 'part').length
}
