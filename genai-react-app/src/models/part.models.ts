import { InstructionDraftInfo, PartVisibilityValue } from './instruction.models'

export type PartScope = 'mine' | 'shared' | 'library' | 'all'

export interface PartResponse {
    id: string;
    /** The latest version; 0 when only its creator's draft exists. */
    version: number;
    name: string;
    text: string;
    role: 'OWNER' | 'EDIT' | 'VIEW';
    creatorId: string;
    creatorName?: string | null;
    visibility: PartVisibilityValue;
    createdAt?: string | null;
    updatedAt?: string | null;
    /** On the list: the caller's draft. With `version` 0 the part is only that draft. */
    draft?: InstructionDraftInfo | null;
}

/** A part as its draft keeps it. */
export interface PartSnapshot {
    name: string;
    text: string;
}

export interface PartListResponse {
    parts: PartResponse[];
    /** Pass as `cursor` for the next page; null on the last one. */
    nextCursor?: string | null;
    /** The code of a message about how a search ran (SEARCH_KEYWORD_ONLY). */
    notice?: string | null;
}

export interface CreatePartRequest {
    name: string;
    text: string;
    /** When the part is made from text selected in that instruction. */
    fromInstructionId?: string;
}

export interface CreatePartDraftRequest {
    name?: string;
    text?: string;
}

export interface PartFollower {
    instructionId: string;
    name: string;
    mode: 'latest' | 'pinned';
    pinnedVersion?: number | null;
}

export interface PartFollowersResponse {
    followers: PartFollower[];
    /** Followers the caller can't see. */
    hidden: number;
    /** Followers whose re-render was refused, with the code why. */
    failed: { instructionId: string; name: string; code: string }[];
}
