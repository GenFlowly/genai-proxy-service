import { moderationErrorFrom } from './moderationService'
import { HttpMethod } from "../constants/http";
import { endpoints } from "../config/endpoints";
import {
    CreatedDraftResponse,
    CreateInstructionDraftRequest,
    CreateInstructionRequest,
    GetCustomerInstructionListResponse,
    InstructionResponse,
    InstructionUsageResponse,
} from "../models/instruction.models";

import { fetchWithRetry } from "../utils/apiUtils";
import { searchErrorFrom } from "./searchError";
import { SearchUserResponse } from "../models/user.models";
import { removeInstruction, upsertInstruction } from "../stores/instructionsStore";
import { serverMessageErrorFrom } from "../utils/serverMessage";
import { accessOf, startChange } from '../utils/changeOrder';

export async function getCustomerInstructions(token: string): Promise<GetCustomerInstructionListResponse> {
    const response = await fetchWithRetry(endpoints.getCustomerInstructions, {
        method: HttpMethod.GET,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Get Instructions failed')
    }

    return (await response.json()) as GetCustomerInstructionListResponse
}

export async function searchInstructions(token: string, query: string): Promise<GetCustomerInstructionListResponse> {
    const url = `${endpoints.searchInstructions}?q=${encodeURIComponent(query)}`
    const response = await fetchWithRetry(url, {
        method: HttpMethod.GET,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await searchErrorFrom(response, 'Search Instructions failed')
    }

    return (await response.json()) as GetCustomerInstructionListResponse
}

export async function getRecentInstructions(token: string, limit = 3): Promise<GetCustomerInstructionListResponse> {
    const response = await fetchWithRetry(`${endpoints.getRecentInstructions}?limit=${limit}`, {
        method: HttpMethod.GET,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Get Recent Instructions failed')
    }

    return (await response.json()) as GetCustomerInstructionListResponse
}

export async function createInstruction(
    token: string,
    request: CreateInstructionRequest
): Promise<InstructionResponse> {
    const response = await fetchWithRetry(endpoints.createInstruction, {
        method: HttpMethod.POST,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(request),
    })

    if (!response.ok) {
        throw await moderationErrorFrom(response, 'Create Instruction failed')
    }

    const created = (await response.json()) as InstructionResponse
    // Write-through: the local instruction list updates here, with the
    // successful call — call sites never mirror it ad hoc.
    upsertInstruction(created)
    return created
}

/**
 * A new instruction, its author's draft alone until its first commit makes
 * v1 (version 0: listed as "draft" to its owner, nobody else sees it). Its
 * drafts then go through /versioning/instructions/{id}/draft.
 */
export async function createInstructionDraft(token: string, request: CreateInstructionDraftRequest): Promise<CreatedDraftResponse> {
    const response = await fetchWithRetry(endpoints.instructionDraft, {
        method: HttpMethod.POST,
        background: true,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(request),
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Create Instruction draft failed')
    const created = (await response.json()) as CreatedDraftResponse
    upsertInstruction({
        id: created.id,
        version: 0,
        name: request.name ?? '',
        instruction: '',
        role: 'OWNER',
        blocks: request.blocks ?? [],
        usageCount: 0,
        draft: { baseVersion: 0, updatedAt: new Date().toISOString() },
    })
    return created
}

/** The public and system instructions offered as starting points. */
export async function getInstructionTemplates(token: string): Promise<GetCustomerInstructionListResponse> {
    const response = await fetchWithRetry(endpoints.instructionTemplates, {
        method: HttpMethod.GET,
        headers: { Authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Get Instruction templates failed')
    return (await response.json()) as GetCustomerInstructionListResponse
}

/** One version of an instruction, as the caller sees it: its blocks, its rendered text and its parts. */
export async function getInstructionVersion(token: string, instructionId: string, version: number): Promise<InstructionResponse> {
    const response = await fetchWithRetry(endpoints.instructionVersion(instructionId, version), {
        method: HttpMethod.GET,
        headers: { Authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Get Instruction version failed')
    return (await response.json()) as InstructionResponse
}

export async function shareInstruction(
    token: string,
    instructionId: string,
    targetCustomerId: string,
    role: 'VIEW' | 'EDIT' = 'VIEW'
): Promise<void> {
    const response = await fetchWithRetry(`${endpoints.createInstruction}/share`, {
        method: HttpMethod.POST,
        safeToRepeat: 'share',
        changes: startChange(accessOf('instruction', instructionId, targetCustomerId)),
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ instructionId, targetCustomerId, role }),
    })

    if (!response.ok) {
        throw await moderationErrorFrom(response, 'Share Instruction failed')
    }
}

export async function unshareInstruction(
    token: string,
    instructionId: string,
    targetCustomerId: string
): Promise<void> {
    const response = await fetchWithRetry(`${endpoints.createInstruction}/share?instructionId=${instructionId}&targetCustomerId=${targetCustomerId}`, {
        method: HttpMethod.DELETE,
        changes: startChange(accessOf('instruction', instructionId, targetCustomerId)),
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Unshare Instruction failed')
    }
}

export async function deleteInstruction(
    token: string,
    instructionId: string
): Promise<void> {
    const response = await fetchWithRetry(`${endpoints.createInstruction}/${instructionId}`, {
        method: HttpMethod.DELETE,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Delete Instruction failed')
    }

    removeInstruction(instructionId)
}

export async function getInstructionSharedUsers(
    token: string,
    instructionId: string
): Promise<SearchUserResponse[]> {
    const response = await fetchWithRetry(`${endpoints.createInstruction}/shared?instructionId=${encodeURIComponent(instructionId)}`, {
        method: HttpMethod.GET,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Get Shared Users failed')
    }

    return (await response.json()) as SearchUserResponse[]
}

export class InstructionApiError extends Error {
    constructor(readonly status: number) {
        super(`Instruction request failed: ${status}`)
    }
}

/** In how many of the caller's conversations the instruction was used, when last, and which. */
export async function getInstructionUsage(token: string, instructionId: string): Promise<InstructionUsageResponse> {
    const response = await fetchWithRetry(endpoints.instructionUsage(instructionId), {
        method: HttpMethod.GET,
        headers: { Authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw new InstructionApiError(response.status)
    return (await response.json()) as InstructionUsageResponse
}
