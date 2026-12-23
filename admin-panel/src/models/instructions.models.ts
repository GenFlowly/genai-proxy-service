/** One piece of an instruction's content: text, or a part placed by id (pinned to a version, or following its latest when null). */
export type InstructionBlock =
    | { type: 'text'; text: string }
    | { type: 'part'; partId: string; version: number | null }
    | { type: 'newpart'; name: string; text: string }

/** The part text a published part block rendered with. */
export interface FrozenPart {
    name: string
    version: number
    text: string
}

/** A part box as the account sees it. */
export interface InstructionPart {
    partId: string
    name: string
    /** The owner's username; also on an unavailable part that still exists, unless a block stands between them. */
    creatorName?: string | null
    visibility?: 'private' | 'shared' | 'public' | null
    role?: string | null
    /** The block's: pinned to it, or null when it follows the part's latest. */
    version: number | null
    /** The part version this instruction version rendered with. */
    renderedVersion?: number | null
    latestVersion?: number | null
    /** The account can't see the part: [name] and [text] are what it rendered with. */
    unavailable?: boolean
    /** The part no longer exists (and is unavailable). */
    deleted?: boolean
    text: string
}

/** An instruction version as the versioning API keeps it. */
export interface InstructionSnapshot {
    name: string
    instruction?: string
    blocks?: InstructionBlock[]
    frozen?: Record<string, FrozenPart>
}

export interface CreateInstructionRequest {
    /** The text, when [blocks] isn't sent: one text block. */
    instruction?: string
    instructionName?: string
    existingInstructionId?: string
    /** The content; an instruction that has part blocks is only saved with them. */
    blocks?: InstructionBlock[]
}

export interface GetCustomerInstructionListResponse {
    instructions: InstructionResponse[]
}

export interface InstructionResponse {
    id: string
    name: string
    version: number
    /** The text every reader uses: [blocks] rendered. */
    instruction: string
    icon?: string | null
    color?: string | null
    tags?: string[] | null
    category?: string | null
    role?: string
    blocks?: InstructionBlock[]
    parts?: InstructionPart[]
}
