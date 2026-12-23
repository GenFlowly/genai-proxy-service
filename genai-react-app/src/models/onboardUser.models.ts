import { AIConfig } from '../context/AIContext'
import { AIVendorAPIKeyStatus } from './storeCustomerVendorAPIKeys.models'
import { VectorDBConfigStatusValue } from './storeCustomerVectorDBConfig.models'
import { InstructionResponse } from './instruction.models'

export interface OnboardCustomerResponse {
    customerId: string
    aiConfigPreferences: {
        preferredModels?: AIConfig[]
        /** Preferred conversation agent (graphId); absent = follow the server default */
        preferredAgentId?: string
        /** The Build page's remembered Code agent (graphId); absent = none picked yet */
        preferredCodeAgentId?: string
        /** Legacy single default embedding model name; absent = platform default */
        embeddingModel?: string
        /** Default embedding model for conversation indexing; falls back to embeddingModel */
        embeddingModelConversations?: string
        /** Default embedding model for notes; falls back to embeddingModel */
        embeddingModelNotes?: string
        /** When the one embedding model was chosen and locked (ISO-8601); absent for models chosen before locking existed */
        embeddingModelChosenAt?: string | null
        /** Memory switches (Settings > Defaults > Learned facts); absent/null = on */
        memoryLearnFromChats?: boolean | null
        memoryLearnFromNotes?: boolean | null
        memoryUseInReplies?: boolean | null
        /** Index chats for search (Settings > Defaults > Search index); absent/null = off */
        indexChats?: boolean | null
        /** Context snapshots (Settings > Defaults > Context); absent/null = the default in utils/contextSettings */
        contextSnapshotsEnabled?: boolean | null
        contextSummarizeAtPercent?: number | null
        contextTurnsPerSnapshot?: number | null
        contextSnapshotSize?: string | null
        contextRebuildEvery?: number | null
        /** The model snapshots run on; absent/null or a blank model = automatic */
        contextSnapshotModel?: AIConfig | null
    }
    aiVendorAPIKeyStatusList: AIVendorAPIKeyStatus[]
    customerInstructions?: InstructionResponse[]
    customerName?: string
    customerPicture?: string
    vectorDBConfigStatusList: {
        vendor: string
        isConfigValid: boolean
        status: VectorDBConfigStatusValue
        updateSuccessful: boolean
    }[]
    /** False only for an account that has never dismissed the first-time setup wizard */
    onboardingCompleted: boolean
    /** True until the customer agrees to the AI data consent screen; absent = don't ask */
    aiDataConsentRequired?: boolean
    /** When the customer last agreed, ISO-8601 UTC */
    aiDataConsentAt?: string | null
    /**
     * Monotonic per-resource counters bumped on every server-side mutation.
     * A cached resource whose stored counter matches the current one is
     * fresh — skip the refetch. Absent/null = no version gating this session.
     */
    cacheVersions?: CacheVersions | null
    /** BYOK or PAYGO; absent/null until the account has a class (treated like BYOK) */
    accountClass?: AccountClass | null
    /** FREE or PAID, for PAYGO */
    tier?: PaygoTier | null
    /** Usage against the FREE caps, for PAYGO FREE only */
    usage?: PaygoUsage | null
}

/** BYOK brings every key; PAYGO runs on the platform's providers. */
export type AccountClass = 'BYOK' | 'PAYGO'

/** A PAYGO plan: FREE is capped, PAID is not. */
export type PaygoTier = 'FREE' | 'PAID'

/** The FREE caps: LLM and embedding usage together, per UTC day and month. */
export interface FreeCaps {
    usdPerDay: number
    usdPerMonth: number
    requestsPerDay: number
}

/** A PAYGO FREE customer's usage against the caps; every time is ISO-8601 UTC. */
export interface PaygoUsage {
    usdToday: number
    usdMonth: number
    requestsToday: number
    caps: FreeCaps
    /** When the customer can run again: the reached cap's reset, else the next daily reset */
    resetsAt: string
    /** The next UTC midnight */
    dayResetsAt: string
    /** Midnight UTC on the first of next month */
    monthResetsAt: string
    /** The cap reached (daily_usd, monthly_usd or daily_requests); null under every cap */
    limitReached?: string | null
}

export interface CacheVersions {
    agents: number
    requestAgents: number
    projects: number
    /** The instructions list and every instruction in it; absent from a server (or the Mac app) that predates it. */
    instructions?: number
    /** The parts lists and every part in them; absent from a server (or the Mac app) that predates it. */
    parts?: number
}
