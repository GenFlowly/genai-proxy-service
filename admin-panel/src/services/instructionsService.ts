import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import {
    CreateInstructionRequest,
    GetCustomerInstructionListResponse,
    InstructionResponse,
} from '../models/instructions.models'

export function getCustomerInstructions(): Promise<GetCustomerInstructionListResponse> {
    return apiFetch<GetCustomerInstructionListResponse>(endpoints.getCustomerInstructions)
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
