import { InstructionResponse } from '../models/instructions.models'

/**
 * The latest version of each instruction this admin account owns: the public instructions the
 * panel manages. Shared and public instructions of other accounts are left out.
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

/** Every stored version of [instructionId], newest first. */
export function versionsOf(instructions: InstructionResponse[] | undefined, instructionId: string): InstructionResponse[] {
    return (instructions ?? [])
        .filter((instruction) => instruction.id === instructionId)
        .sort((a, b) => b.version - a.version)
}
