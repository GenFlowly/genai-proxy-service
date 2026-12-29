import type { Block } from '@genflowly/component-library'

export type { Block as InstructionBlock } from '@genflowly/component-library'

export interface CreateInstructionRequest {
    instruction: string;
    instructionName?: string | null;
    existingInstructionId?: string | null;
    /** The content; an instruction that has part blocks can only be saved with them. */
    blocks?: Block[] | null;
}

/** Who can see a part besides its creator: nobody, named people, or everyone (the Library). */
export type PartVisibilityValue = 'private' | 'shared' | 'public';

/** A part box as the reader sees it, one per part block of the instruction version. */
export interface InstructionPartResponse {
    partId: string;
    /** The part's name; the name it rendered with when the reader can't see it. */
    name: string;
    /** Null when unavailable. */
    creatorName?: string | null;
    visibility?: PartVisibilityValue | null;
    role?: 'OWNER' | 'EDIT' | 'VIEW' | null;
    /** The block's: the pinned version, or null when it follows the latest. */
    version?: number | null;
    /** The part version this instruction version rendered with. */
    renderedVersion?: number | null;
    /** Null when unavailable. */
    latestVersion?: number | null;
    /** The reader can't see the part (not shared with them, or deleted): `text` is the text it rendered with. */
    unavailable?: boolean;
    /** The part no longer exists. */
    deleted?: boolean;
    /** The part text this instruction version rendered with. */
    text?: string;
}

/** That the caller has a draft of a listed item: what it started from (0: no version yet) and when it was saved. */
export interface InstructionDraftInfo {
    baseVersion: number;
    updatedAt: string;
}

export interface InstructionResponse {
    id: string;
    /** 0: only the owner's draft exists. */
    version: number;
    name: string;
    /** The rendered text every reader uses. */
    instruction: string;
    icon?: string | null;
    color?: string | null;
    category?: string | null;
    tags?: string[] | null;
    role?: 'OWNER' | 'EDIT' | 'VIEW';
    /** When this version was saved; null for versions saved before that was kept. */
    createdAt?: string | null;
    /** The content; absent on responses from before blocks, read as one text block. */
    blocks?: Block[] | null;
    parts?: InstructionPartResponse[] | null;
    /** On the list: the caller's conversations that used it, and the last time. */
    usageCount?: number | null;
    lastUsedAt?: string | null;
    /** On the list: the caller's draft of it. */
    draft?: InstructionDraftInfo | null;
}

/** The caller's own use of an instruction. */
export interface InstructionUsageResponse {
    /** Conversations that used it, deleted ones included. */
    usageCount: number;
    lastUsedAt?: string | null;
    /** The conversations that still exist, newest first. */
    conversations: InstructionUsageConversation[];
    /** Conversations past the listing limit, not looked up. */
    omitted?: number;
}

export interface InstructionUsageConversation {
    conversationId: string;
    title?: string | null;
    firstUsedAt?: string | null;
}

export interface GetCustomerInstructionListResponse {
    instructions: InstructionResponse[];
    /** The code of a message about how a search ran (SEARCH_KEYWORD_ONLY). */
    notice?: string | null;
}

/** A new instruction's draft: its name and blocks, before its first commit. */
export interface CreateInstructionDraftRequest {
    name?: string;
    blocks?: Block[];
}

export interface CreatedDraftResponse {
    id: string;
}

/** An instruction's content as its blocks; a response from before blocks is one text block. */
export function blocksOf(instruction: Pick<InstructionResponse, 'blocks' | 'instruction'>): Block[] {
    if (instruction.blocks && instruction.blocks.length > 0) return instruction.blocks
    return instruction.instruction ? [{ type: 'text', text: instruction.instruction }] : []
}
