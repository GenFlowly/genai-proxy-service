import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import {
    CreateInstructionRequest,
    GetCustomerInstructionListResponse,
    InstructionResponse,
    InstructionSnapshot,
} from '../models/instructions.models'
import { VersionDetail, VersionHistory } from '../models/agentEditor.models'

export function getCustomerInstructions(): Promise<GetCustomerInstructionListResponse> {
    return apiFetch<GetCustomerInstructionListResponse>(endpoints.getCustomerInstructions)
}

/** [instructionId]'s versions, newest first, without their contents. */
export function getInstructionHistory(instructionId: string, limit = 100): Promise<VersionHistory> {
    return apiFetch<VersionHistory>(`${endpoints.instructionVersioning(instructionId)}/versions?limit=${limit}`)
}

/** One version of [instructionId], with its name, blocks and rendered text. */
export function getInstructionVersion(instructionId: string, version: number): Promise<VersionDetail<InstructionSnapshot>> {
    return apiFetch<VersionDetail<InstructionSnapshot>>(`${endpoints.instructionVersioning(instructionId)}/versions/${encodeURIComponent(String(version))}`)
}

export function createInstruction(request: CreateInstructionRequest): Promise<InstructionResponse> {
    return apiFetch<InstructionResponse>(endpoints.createInstruction, { method: 'POST', body: request })
}

export async function deleteInstruction(instructionId: string): Promise<void> {
    await apiFetch(`${endpoints.createInstruction}/${encodeURIComponent(instructionId)}`, { method: 'DELETE' })
}

/**
 * Make an instruction public. The backend models public visibility as a
 * share with the literal "PUBLIC" customer.
 */
export async function shareInstructionPublic(instructionId: string, role: 'VIEW' | 'EDIT' = 'VIEW'): Promise<void> {
    await apiFetch(endpoints.shareInstruction, {
        method: 'POST',
        body: { instructionId, targetCustomerId: 'PUBLIC', role },
    })
}
