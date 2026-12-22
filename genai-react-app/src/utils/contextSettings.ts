import type { AIConfig } from '../context/AIContext'
import type { AIConfigPreferences } from '../stores/aiPreferencesStore'

export type SnapshotSize = 'small' | 'medium' | 'large'

/** The choices and defaults the proxy server's ContextSettings validates against; keep them equal. */
export const SUMMARIZE_AT_CHOICES = [50, 70, 85]
export const DEFAULT_SUMMARIZE_AT = 70
export const TURNS_PER_SNAPSHOT_MIN = 3
export const TURNS_PER_SNAPSHOT_MAX = 20
export const DEFAULT_TURNS_PER_SNAPSHOT = 6
export const SNAPSHOT_SIZES: SnapshotSize[] = ['small', 'medium', 'large']
export const DEFAULT_SNAPSHOT_SIZE: SnapshotSize = 'medium'
export const REBUILD_EVERY_MIN = 1
export const REBUILD_EVERY_MAX = 20
export const DEFAULT_REBUILD_EVERY = 5

/** The account's context settings with every unset field at its default. */
export interface ContextSettings {
    enabled: boolean
    summarizeAtPercent: number
    turnsPerSnapshot: number
    snapshotSize: SnapshotSize
    rebuildEvery: number
    /** Null: automatic, the server picks the model. */
    snapshotModel: AIConfig | null
}

const inRange = (value: number | null | undefined, min: number, max: number): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max

/** `from`..`to`, both included. */
export const rangeOf = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i)

/** A stored snapshot model, or null when none is chosen: a blank vendor or model is how a save clears it. */
export function snapshotModelOf(model: AIConfig | null | undefined): AIConfig | null {
    return model?.aiVendor?.trim() && model.model?.trim() ? model : null
}

/**
 * The stored preferences read the way the server reads them: a field that
 * was never set, or no longer validates, is at its default.
 */
export function contextSettingsOf(preferences: Partial<AIConfigPreferences> | null | undefined): ContextSettings {
    const summarizeAt = preferences?.contextSummarizeAtPercent
    const turns = preferences?.contextTurnsPerSnapshot
    const size = preferences?.contextSnapshotSize
    const rebuild = preferences?.contextRebuildEvery
    return {
        enabled: preferences?.contextSnapshotsEnabled !== false,
        summarizeAtPercent: summarizeAt != null && SUMMARIZE_AT_CHOICES.includes(summarizeAt) ? summarizeAt : DEFAULT_SUMMARIZE_AT,
        turnsPerSnapshot: inRange(turns, TURNS_PER_SNAPSHOT_MIN, TURNS_PER_SNAPSHOT_MAX) ? turns : DEFAULT_TURNS_PER_SNAPSHOT,
        snapshotSize: SNAPSHOT_SIZES.find(choice => choice === size) ?? DEFAULT_SNAPSHOT_SIZE,
        rebuildEvery: inRange(rebuild, REBUILD_EVERY_MIN, REBUILD_EVERY_MAX) ? rebuild : DEFAULT_REBUILD_EVERY,
        snapshotModel: snapshotModelOf(preferences?.contextSnapshotModel),
    }
}
