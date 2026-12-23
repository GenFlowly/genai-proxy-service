import { useCallback, useEffect, useRef, useState } from 'react'
import { savedVersionText } from '@genflowly/component-library'
import type { Block, PartBlock, PartBoxPart } from '@genflowly/component-library'
import { useAuth } from '../../context/AuthContext'
import { InstructionPartResponse } from '../../models/instruction.models'
import { PartResponse } from '../../models/part.models'
import { getPart, getPartVersion } from '../../services/partService'
import { boxPart, readerVisibility } from './partInfo'

/** What the sheet knows of one part: how its box names it, and the texts of its versions. */
export interface KnownPart {
    summary: PartBoxPart
    /** Each known version's text. */
    texts: Record<number, string>
    /** The latest version's text. */
    latestText?: string
    /** The text the instruction last rendered with, kept for when the part can't be read. */
    frozen?: string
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

function merge(current: KnownParts, incoming: KnownParts): KnownParts {
    const next = { ...current }
    for (const [id, part] of Object.entries(incoming)) {
        const had = current[id]
        next[id] = had
            ? { summary: part.summary, texts: { ...had.texts, ...part.texts }, latestText: part.latestText ?? had.latestText, frozen: part.frozen ?? had.frozen }
            : part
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

const needsLatest = (part: KnownPart | undefined) => !part || (!part.summary.unavailable && part.latestText === undefined)

/**
 * The parts a sheet's boxes name: seeded from the instruction's response,
 * taught by the picker and by new parts, and fetched for any box whose text
 * isn't known yet (the latest version, or the one it pins).
 */
export function useSheetParts(seed: InstructionPartResponse[] | null | undefined, blocks: readonly Block[]) {
    const { getAccessTokenSilently, isAuthenticated } = useAuth()
    const [known, setKnown] = useState<KnownParts>(() => fromInstruction(seed))
    const asked = useRef(new Set<string>())

    useEffect(() => {
        setKnown(current => merge(current, fromInstruction(seed)))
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
                        setKnown(current => ({
                            ...current,
                            [block.partId]: {
                                summary: { ...(current[block.partId]?.summary ?? boxPart(block.partId, undefined)), unavailable: true },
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
