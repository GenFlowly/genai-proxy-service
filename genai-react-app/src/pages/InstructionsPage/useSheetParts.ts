import { useCallback, useEffect, useRef, useState } from 'react'
import { savedVersionText } from '@genflowly/component-library'
import type { Block, PartBlock, PartBoxPart } from '@genflowly/component-library'
import { useAuth } from '../../context/AuthContext'
import { InstructionPartResponse } from '../../models/instruction.models'
import { PartResponse } from '../../models/part.models'
import { getPart, getPartVersion } from '../../services/partService'
import { getVersion, getVersionHistory } from '../../services/versioningService'
import { boxPart, readerVisibility } from './partInfo'

// How far back the versions are searched for a part's frozen text.
const FROZEN_LOOKUP_VERSIONS = 20

/** A published instruction version's frozen map: the name, version and text each part rendered with. */
interface FrozenSnapshot {
    frozen?: Record<string, { name?: string; text?: string }>
}

/** Where the instruction can tell the text a box's part rendered with: a version that placed it. */
export interface FrozenSource {
    instructionId: string | null
    /** The version the draft started from, read first. */
    baseVersion: number | null
}

/**
 * The name and text [partId] last rendered with in the instruction: from the
 * draft's base version, else from the version before the part became text
 * (or the newest one that re-rendered it). Null when no version says.
 */
async function findFrozen(token: string, instructionId: string, baseVersion: number | null, partId: string) {
    const read = async (version: number) => {
        try {
            const found = (await getVersion<FrozenSnapshot>(token, 'instructions', instructionId, version)).snapshot?.frozen?.[partId]
            return found?.text !== undefined ? found : null
        } catch {
            return null
        }
    }
    if (baseVersion && baseVersion > 0) {
        const found = await read(baseVersion)
        if (found) return found
    }
    try {
        const { versions } = await getVersionHistory(token, 'instructions', instructionId, null, FROZEN_LOOKUP_VERSIONS)
        for (const summary of versions) {
            if (summary.details?.partId !== partId) continue
            const version = summary.reason === 'PART_REMOVED' ? summary.version - 1 : summary.version
            if (version < 1 || version === baseVersion) continue
            const found = await read(version)
            if (found) return found
        }
    } catch {
        // No versions to read: the box stays empty.
    }
    return null
}

/** What the sheet knows of one part: how its box names it, and the texts of its versions. */
export interface KnownPart {
    summary: PartBoxPart
    /** Each known version's text. */
    texts: Record<number, string>
    /** The latest version's text. */
    latestText?: string
    /** The text the instruction last rendered with, kept for when the part can't be read. */
    frozen?: string
    /** The latest is read again: it came from a version of the instruction that's no longer on screen. */
    reread?: boolean
}

export type KnownParts = Record<string, KnownPart>

function fromInstruction(parts: InstructionPartResponse[] | null | undefined): KnownParts {
    const known: KnownParts = {}
    for (const part of parts ?? []) {
        const texts: Record<number, string> = {}
        if (part.renderedVersion != null && part.text != null) texts[part.renderedVersion] = part.text
        const following = part.version == null && part.renderedVersion != null && part.renderedVersion === part.latestVersion
        known[part.partId] = {
            summary: boxPart(part.partId, part),
            texts,
            latestText: following ? part.text : undefined,
            frozen: part.text,
        }
    }
    return known
}

const latestOf = (part: KnownPart) => part.summary.latestVersion ?? 0

/**
 * What [incoming] says of its parts over what was known: a version's text
 * never changes, but the latest only holds for the version it was read at,
 * so the newer reading of it wins.
 */
function merge(current: KnownParts, incoming: KnownParts): KnownParts {
    const next = { ...current }
    for (const [id, part] of Object.entries(incoming)) {
        const had = current[id]
        if (!had) {
            next[id] = part
            continue
        }
        const texts = { ...had.texts, ...part.texts }
        const frozen = part.frozen ?? had.frozen
        if (latestOf(had) > latestOf(part)) {
            next[id] = { ...had, texts, frozen }
            continue
        }
        const latest = part.summary.latestVersion
        next[id] = {
            summary: part.summary,
            texts,
            latestText: part.latestText
                ?? (latestOf(had) === latestOf(part) && !had.reread ? had.latestText : undefined)
                ?? (latest != null ? texts[latest] : undefined),
            frozen,
        }
    }
    return next
}

const summaryOf = (part: PartResponse): PartBoxPart => ({
    id: part.id,
    name: part.name,
    creatorName: part.creatorName ?? '',
    visibility: readerVisibility(part.role, part.visibility),
    latestVersion: part.version > 0 ? part.version : null,
})

/** The text a box shows: the version it names, else the text the instruction rendered with. */
export function savedTextOf(known: KnownParts, block: PartBlock): string {
    const part = known[block.partId]
    if (!part) return ''
    if (part.summary.unavailable) return part.frozen ?? ''
    return savedVersionText({ text: part.latestText, versionTexts: part.texts }, part.summary.latestVersion, block.version) ?? ''
}

const needsLatest = (part: KnownPart | undefined) =>
    !part || (!part.summary.unavailable && (part.latestText === undefined || !!part.reread))

/**
 * The parts a sheet's boxes name: seeded from the instruction's response,
 * taught by the picker and by new parts, and fetched for any box whose text
 * isn't known yet (the latest version, or the one it pins).
 */
export function useSheetParts(seed: InstructionPartResponse[] | null | undefined, blocks: readonly Block[], frozenSource?: FrozenSource) {
    const { getAccessTokenSilently, isAuthenticated } = useAuth()
    const [known, setKnown] = useState<KnownParts>(() => fromInstruction(seed))
    const asked = useRef(new Set<string>())
    const seeded = useRef(seed)

    // Another version of the instruction (or the list without its parts): the
    // latest of a part it doesn't describe may have moved since it was read.
    useEffect(() => {
        if (seeded.current === seed) return
        seeded.current = seed
        const incoming = fromInstruction(seed)
        for (const key of Array.from(asked.current)) {
            const [id, which] = key.split('@')
            if (which === 'latest' && !incoming[id]) asked.current.delete(key)
        }
        setKnown(current => {
            const next = merge(current, incoming)
            for (const id of Object.keys(current)) {
                if (!incoming[id] && !next[id].summary.unavailable) next[id] = { ...next[id], reread: true }
            }
            return next
        })
    }, [seed])

    const learn = useCallback((part: PartResponse) => {
        setKnown(current => {
            const had = current[part.id]
            return {
                ...current,
                [part.id]: {
                    summary: summaryOf(part),
                    texts: { ...had?.texts, [part.version]: part.text },
                    latestText: part.text,
                    frozen: had?.frozen,
                },
            }
        })
    }, [])

    useEffect(() => {
        if (!isAuthenticated) return
        const wanted = blocks.filter((block): block is PartBlock => block.type === 'part')
        for (const block of wanted) {
            const part = known[block.partId]
            const latestKey = `${block.partId}@latest`
            if (needsLatest(part) && !asked.current.has(latestKey)) {
                asked.current.add(latestKey)
                void (async () => {
                    try {
                        learn(await getPart(await getAccessTokenSilently(), block.partId))
                    } catch {
                        // Known to be someone else's, it's no longer shared; yours, or known only by this box, it was deleted.
                        setKnown(current => ({
                            ...current,
                            [block.partId]: {
                                summary: {
                                    ...(current[block.partId]?.summary ?? boxPart(block.partId, undefined)),
                                    unavailable: current[block.partId]?.summary.creatorName
                                        && current[block.partId]?.summary.visibility !== 'yours' ? true : 'deleted',
                                },
                                texts: current[block.partId]?.texts ?? {},
                                frozen: current[block.partId]?.frozen,
                            },
                        }))
                    }
                })()
            }
            const version = block.version
            const pinnedKey = `${block.partId}@${version}`
            if (version !== null && part && !part.summary.unavailable && part.texts[version] === undefined
                && part.summary.latestVersion !== version && !asked.current.has(pinnedKey)) {
                asked.current.add(pinnedKey)
                void (async () => {
                    try {
                        const found = await getPartVersion(await getAccessTokenSilently(), block.partId, version)
                        setKnown(current => current[block.partId]
                            ? { ...current, [block.partId]: { ...current[block.partId], texts: { ...current[block.partId].texts, [version]: found.text } } }
                            : current)
                    } catch {
                        // The box shows the text it rendered with until the version can be read.
                    }
                })()
            }
        }
    }, [blocks, known, learn, getAccessTokenSilently, isAuthenticated])

    // A box whose part can't be read and whose text the instruction's response didn't carry
    // (the part was deleted and the latest version holds text instead): its versions tell.
    const frozenFrom = frozenSource?.instructionId
    const frozenBase = frozenSource?.baseVersion ?? null
    useEffect(() => {
        if (!isAuthenticated || !frozenFrom) return
        for (const block of blocks) {
            if (block.type !== 'part') continue
            const part = known[block.partId]
            const key = `${block.partId}@frozen`
            if (!part?.summary.unavailable || part.frozen !== undefined || asked.current.has(key)) continue
            asked.current.add(key)
            void (async () => {
                const found = await findFrozen(await getAccessTokenSilently(), frozenFrom, frozenBase, block.partId)
                if (!found) return
                setKnown(current => {
                    const had = current[block.partId]
                    if (!had) return current
                    return { ...current, [block.partId]: { ...had, frozen: found.text, summary: { ...had.summary, name: had.summary.name || found.name || '' } } }
                })
            })()
        }
    }, [blocks, known, frozenFrom, frozenBase, getAccessTokenSilently, isAuthenticated])

    /** A part renamed on the sheet: its new name and latest version. */
    const rename = useCallback((partId: string, name: string, version: number) => {
        setKnown(current => {
            const had = current[partId]
            if (!had) return current
            const texts = had.latestText !== undefined ? { ...had.texts, [version]: had.latestText } : had.texts
            return { ...current, [partId]: { ...had, summary: { ...had.summary, name, latestVersion: version }, texts } }
        })
    }, [])

    /** Teaches the sheet the parts another instruction holds (a template or a copy). */
    const learnInstructionParts = useCallback((parts: InstructionPartResponse[] | null | undefined) => {
        setKnown(current => merge(current, fromInstruction(parts)))
    }, [])

    return { known, learn, rename, learnInstructionParts }
}
