import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { BlockEditor, PartBox, PartPicker, PillButton, SelectionPill } from '@genflowly/component-library'
import type {
    Block,
    BlockEditorHandle,
    BlockEditorPartApi,
    BlockEditorProps,
    BoxBlock,
    NewPartBlock,
    PartBlock,
    PartBoxLabels,
    PartPickerGroupKey,
    PartPickerItem,
    PartPickerProps,
    SelectionPillSelection,
    TextEditorSelectionRange,
} from '@genflowly/component-library'
import { ICONS } from '../../constants/icons'
import { useAuth } from '../../context/AuthContext'
import { useToast } from '../../context/ToastContext'
import { INSTRUCTION_TEMPLATES_QUERY_KEY } from '../../hooks/queries/queryKeys'
import { PART_SEARCH_LIMIT, cachedPart, listedPartIds, showPartInLists, usePartSearch, usePartsList } from '../../hooks/queries/useParts'
import { blocksOf, InstructionPartResponse, InstructionResponse } from '../../models/instruction.models'
import { PartResponse, PartSnapshot } from '../../models/part.models'
import { getInstructionTemplates } from '../../services/instructionService'
import { createPart, findCreatedPart, getPart } from '../../services/partService'
import { commitDraft, getDraft, isDraftChanged, saveDraft } from '../../services/versioningService'
import { ServerMessageError } from '../../utils/serverMessage'
import { InstructionSnapshot, emptyNewParts, isBlankSnapshot, nameFromText, partBlockCount } from './instructionModel'
import { partBoxLabels, partPickerLabels } from './instructionLabels'
import { LIBRARY_PATH, partPath } from './instructionPaths'
import { boxPart, pickerItem } from './partInfo'
import { KnownParts, savedTextOf, useSheetParts } from './useSheetParts'
import { hostRefusalText, useAccountHint } from '../../components/common/AccountHint/AccountHint'
import { noticeSaid } from '../../stores/hostRefusalStore'
import styles from './InstructionSheet.module.scss'

// How long a box just placed keeps its ring.
const HIGHLIGHT_MS = 2000
// The Library group shows the start of the list; Browse the whole library has the rest.
const PICKER_LIBRARY_ITEMS = 5
const PREVIEW_CHARS = 120

/** Where to put a part placed from the picker. */
type PickerSource = { kind: 'slash'; rect: DOMRect | null } | { kind: 'button'; anchor: HTMLElement }

/** A part on its way to the server (Make this a part) or being renamed right after. */
interface Naming {
    /** The placeholder box while the part is created, then the part's id. */
    target: NewPartBlock | string
    value: string
    original: string
}

/** The part being made of a New part box: one box makes one part, whatever is typed in it meanwhile. */
interface NewPart {
    /** What the box held when it was last left. */
    left: PartSnapshot
    busy: boolean
    /** The part as it was sent, with the parts there were before; without [made], nobody knows whether it was made. */
    sent: { part: PartSnapshot; listed: ReadonlySet<string> } | null
    /** The part, with the name and text it was last given from here. */
    made: PartResponse | null
}

const heldBy = (box: NewPartBlock): PartSnapshot => ({ name: box.name.trim(), text: box.text })
const samePart = (a: PartSnapshot, b: PartSnapshot) => a.name === b.name && a.text === b.text

/** Commits [snapshot] over version [base] of a part; the new version's number. */
async function commitPart(token: string, partId: string, base: number, snapshot: PartSnapshot): Promise<number> {
    const saved = await saveDraft<PartSnapshot>(token, 'parts', partId, { baseVersion: base, rev: null, snapshot })
        .catch(async error => {
            // The draft in the way is this one when an earlier try lost its answer.
            const held = isDraftChanged(error) ? await getDraft<PartSnapshot>(token, 'parts', partId) : null
            if (held?.draft && held.snapshot && samePart(held.snapshot, snapshot)) return held
            throw error
        })
    return (await commitDraft(token, 'parts', partId, { rev: saved.draft?.rev ?? 0 })).version
}

/** A part that should land on the sheet once it opens (Add to this instruction, in the Library). */
export interface AddPartRequest {
    partId: string
    version: number | null
}

export interface InstructionSheetProps {
    /** The instruction's id; null for one not saved yet. */
    instructionId: string | null
    snapshot: InstructionSnapshot
    /** Left out, the sheet is read-only: a past version, or an instruction shared to view. */
    onChange?: (next: InstructionSnapshot) => void
    /** A past version: only the boxes' names link. */
    record?: boolean
    /** "Not committed yet · only you can see it", or "v4 · committed Nov 30 · created by nkrt". */
    meta: string
    /** The parts its boxes name, as the instruction's response lists them. */
    parts: InstructionPartResponse[]
    /** The caller's own instructions, for Copy an instruction. */
    ownInstructions?: InstructionResponse[]
    /** The last refused commit: a box naming a deleted part turns into its text. */
    commitFailure?: Error | null
    /** The version the draft started from: where a deleted part's text is looked up first. */
    draftBase?: number | null
    addPart?: AddPartRequest | null
    onAddPartDone?: () => void
    'data-testid'?: string
}

interface SheetContextValue {
    known: KnownParts
    boxLabels: Partial<PartBoxLabels>
    editable: boolean
    record: boolean
    highlighted: BoxBlock | null
    naming: Naming | null
    setNamingValue: (value: string) => void
    finishNaming: () => void
    openPart: (partId: string) => void
    createNewPart: (block: NewPartBlock, api: BlockEditorPartApi) => void
}

const SheetContext = createContext<SheetContextValue | null>(null)

const isHighlighted = (highlighted: BoxBlock | null, block: BoxBlock) =>
    highlighted === block || (highlighted?.type === 'part' && block.type === 'part' && highlighted.partId === block.partId)

/** One box on the sheet, drawn from what the sheet knows of its part. */
function SheetPartBox({ block, index, api }: { block: BoxBlock; index: number; api: BlockEditorPartApi }) {
    const sheet = useContext(SheetContext)!
    const testId = `part-box-${index}`
    const highlight = isHighlighted(sheet.highlighted, block)
    const naming = sheet.naming

    if (block.type === 'newpart') {
        if (naming && naming.target === block) {
            return (
                <PartBox
                    part={{ id: '', name: naming.value, creatorName: '', visibility: 'yours', latestVersion: 1 }}
                    labels={sheet.boxLabels}
                    savedText={block.text}
                    editable={false}
                    highlight
                    naming={{ value: naming.value, onChange: sheet.setNamingValue, onDone: sheet.finishNaming }}
                    data-testid={testId}
                />
            )
        }
        return (
            <PartBox
                labels={sheet.boxLabels}
                newPart={{
                    name: block.name,
                    text: block.text,
                    onChange: next => api.update({ type: 'newpart', name: next.name, text: next.text }),
                    onCreate: () => sheet.createNewPart(block, api),
                }}
                readOnly={!sheet.editable}
                highlight={highlight}
                data-testid={testId}
            />
        )
    }

    const known = sheet.known[block.partId]
    const summary = known?.summary ?? boxPart(block.partId, undefined)
    const savedText = savedTextOf(sheet.known, block)
    const renaming = naming && naming.target === block.partId
    return (
        <PartBox
            part={summary}
            labels={sheet.boxLabels}
            mode={{ version: block.version }}
            savedText={savedText}
            onModeChange={mode => api.update({ ...block, version: mode.version })}
            onUpdateToLatest={() => api.update({ ...block, version: null })}
            onRemove={() => api.replaceWithText(savedText)}
            onOpenPart={() => sheet.openPart(block.partId)}
            editable={sheet.editable}
            readOnly={sheet.record}
            highlight={highlight || !!renaming}
            naming={renaming ? { value: naming.value, onChange: sheet.setNamingValue, onDone: sheet.finishNaming } : undefined}
            pinnedNote={summary.visibility === 'public' && block.version !== null}
            data-testid={testId}
        />
    )
}

const renderPart: BlockEditorProps['renderPart'] = (block, index, api) => <SheetPartBox block={block} index={index} api={api} />

const instructionItem = (instruction: InstructionResponse): PartPickerItem => ({
    id: instruction.id,
    name: instruction.name,
    creatorName: '',
    visibility: 'yours',
    latestVersion: instruction.version,
    preview: instruction.instruction.slice(0, PREVIEW_CHARS),
})

/** The lists filtered on the page, for an account whose search isn't set up. */
const filterParts = (parts: PartResponse[] | undefined, query: string) => {
    if (!parts) return undefined
    const needle = query.trim().toLowerCase()
    return parts
        .filter(part => part.name.toLowerCase().includes(needle) || part.text.slice(0, PREVIEW_CHARS).toLowerCase().includes(needle))
        .slice(0, PART_SEARCH_LIMIT)
}

const matches = (instruction: InstructionResponse, query: string) => {
    const needle = query.trim().toLowerCase()
    return !needle || instruction.name.toLowerCase().includes(needle) || instruction.instruction.toLowerCase().includes(needle)
}

/**
 * The instruction as one document: its name, a line about its version, the
 * text with its part boxes, and the foot with the word count and Add a part.
 * `/` at the start of a word, or Add a part, opens the part picker; a
 * selection offers Make this a part. An empty sheet offers its starters.
 */
export default function InstructionSheet({
    instructionId, snapshot, onChange, record = false, meta, parts, ownInstructions = [], commitFailure, draftBase = null, addPart, onAddPartDone,
    'data-testid': testId = 'instruction-sheet',
}: InstructionSheetProps): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { getAccessTokenSilently, isAuthenticated, refreshInstructions } = useAuth()
    const queryClient = useQueryClient()
    const { showToast } = useToast()
    const editor = useRef<BlockEditorHandle>(null)
    const scopeRef = useRef<HTMLElement>(null)
    const editable = !!onChange && !record
    const { known, learn, rename, learnInstructionParts } = useSheetParts(parts, snapshot.blocks, { instructionId, baseVersion: draftBase })
    const knownRef = useRef(known)
    knownRef.current = known
    const snapshotRef = useRef(snapshot)
    snapshotRef.current = snapshot
    const blocksRef = useRef(snapshot.blocks)
    blocksRef.current = snapshot.blocks
    const [words, setWords] = useState(0)
    const [highlighted, setHighlighted] = useState<BoxBlock | null>(null)
    const [naming, setNaming] = useState<Naming | null>(null)
    const namingRef = useRef(naming)
    namingRef.current = naming
    const renameAfterCreate = useRef<string | null>(null)
    const [picker, setPicker] = useState<PickerSource | null>(null)
    const [pickerQuery, setPickerQuery] = useState('')
    const [slashQuery, setSlashQuery] = useState('')
    const [starterMenu, setStarterMenu] = useState<{ kind: 'templates' | 'copy'; anchor: HTMLElement } | null>(null)
    const [starterQuery, setStarterQuery] = useState('')
    const [selection, setSelection] = useState<SelectionPillSelection<TextEditorSelectionRange> | null>(null)
    const caretKnown = useRef(false)
    const newParts = useRef(new WeakMap<BlockEditorPartApi, NewPart>())

    useEffect(() => {
        setWords(editor.current?.wordCount() ?? 0)
    }, [snapshot.blocks, known])

    useEffect(() => {
        if (!highlighted) return
        const timer = setTimeout(() => setHighlighted(null), HIGHLIGHT_MS)
        return () => clearTimeout(timer)
    }, [highlighted])

    const partText = useCallback((block: BoxBlock) =>
        block.type === 'newpart' ? block.text : savedTextOf(knownRef.current, block), [])

    const apiOf = useCallback((match: (block: Block) => boolean): BlockEditorPartApi | null => {
        const index = blocksRef.current.findIndex(match)
        return index < 0 ? null : editor.current?.partApi(index) ?? null
    }, [])

    // ── Picking a part ──────────────────────────────────────────────────────

    // Without the account only your own parts are here; Shared with me and the Library say why.
    const { hint: accountHint } = useAccountHint()
    const mine = usePartsList('mine', !!picker)
    const shared = usePartsList('shared', !!picker && !accountHint)
    const library = usePartsList('library', !!picker && !accountHint)
    const query = pickerQuery.trim() !== '' ? pickerQuery : ''
    const search = usePartSearch(query, !!picker && query !== '')
    // Searched, unless the account's search isn't set up (null) or the host refuses it: then filtered here.
    const searching = query !== '' && search.data !== null && hostRefusalText(search.error) === null
    const listed = useMemo(() => {
        const byGroup: Record<PartPickerGroupKey, PartResponse[] | undefined> = searching
            ? { mine: search.data?.mine, shared: search.data?.shared, library: search.data?.library }
            : query
                ? { mine: filterParts(mine.data?.parts, query), shared: filterParts(shared.data?.parts, query), library: filterParts(library.data?.parts, query) }
                : { mine: mine.data?.parts, shared: shared.data?.parts, library: library.data?.parts.slice(0, PICKER_LIBRARY_ITEMS) }
        return byGroup
    }, [searching, query, search.data, mine.data, shared.data, library.data])
    const pickerLoading = (key: PartPickerGroupKey) => searching
        ? search.isFetching && !search.data
        : (key === 'mine' ? mine : key === 'shared' ? shared : library).isPending
    const groups: PartPickerProps['groups'] = useMemo(() => {
        const group = (key: PartPickerGroupKey) => {
            if (accountHint && key !== 'mine') return { items: [], hint: accountHint }
            const items = (listed[key] ?? []).filter(part => part.version > 0).map(pickerItem)
            const failed = searching ? search.isError : (key === 'mine' ? mine : key === 'shared' ? shared : library).isError
            return {
                items,
                loading: pickerLoading(key),
                empty: !pickerLoading(key) && !failed && items.length === 0,
                hint: failed ? t('instructionsPage.sheet.partsFailed') : undefined,
            }
        }
        return { mine: group('mine'), shared: group('shared'), library: group('library') }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- pickerLoading reads the same queries
    }, [listed, searching, search.isError, search.isFetching, mine.isPending, shared.isPending, library.isPending, mine.isError, shared.isError, library.isError, accountHint, t])

    const closePicker = useCallback(() => {
        if (picker?.kind === 'slash') editor.current?.cancelSlash()
        setPicker(null)
        setPickerQuery('')
        setSlashQuery('')
    }, [picker])

    const place = useCallback((block: BoxBlock) => {
        const handle = editor.current
        if (!handle) return
        const placed = picker?.kind === 'slash' ? handle.completeSlash(block) : null
        if (placed === null) handle.insertPartAt(caretKnown.current ? 'cursor' : 'end', block)
        setHighlighted(block)
        setPicker(null)
        setPickerQuery('')
        setSlashQuery('')
    }, [picker])

    const pick = useCallback((item: PartPickerItem, group: PartPickerGroupKey) => {
        const existing = blocksRef.current.find((block): block is PartBlock => block.type === 'part' && block.partId === item.id)
        if (existing) {
            setHighlighted(existing)
            closePicker()
            return
        }
        const full = [...(listed.mine ?? []), ...(listed.shared ?? []), ...(listed.library ?? [])].find(part => part.id === item.id)
        if (full) learn(full)
        // A Library part is placed pinned to the version adopted: nobody else's later edit reaches the prompt unasked.
        place({ type: 'part', partId: item.id, version: group === 'library' ? item.latestVersion : null })
    }, [listed, learn, place, closePicker])

    const newPart = useCallback((name: string) => {
        place({ type: 'newpart', name, text: '' })
    }, [place])

    const createNewPart = useCallback(async (block: NewPartBlock, api: BlockEditorPartApi) => {
        const box: NewPart = newParts.current.get(api) ?? { left: heldBy(block), busy: false, sent: null, made: null }
        newParts.current.set(api, box)
        box.left = heldBy(block)
        if (box.busy) return
        box.busy = true
        try {
            const token = await getAccessTokenSilently()
            if (box.sent && !box.made) {
                box.made = await findCreatedPart(token, box.sent.part, box.sent.listed, false)
                // Leaving the box again doesn't make a second part: without the first, the commit makes it.
                if (!box.made) return
            }
            if (!box.made) {
                const sent = { part: box.left, listed: listedPartIds(queryClient) }
                box.sent = sent
                const created = await createPart(token, sent.part).catch(error => {
                    if (!noticeSaid(error)) box.sent = null
                    throw error
                })
                box.made = { ...created, ...sent.part }
            }
            showPartInLists(queryClient, box.made)
            const holds = () => {
                const now = blocksRef.current.find((other, index) => other.type === 'newpart' && editor.current?.partApi(index) === api)
                return now?.type === 'newpart' ? heldBy(now) : null
            }
            for (let now = holds(); now && !samePart(now, box.made); now = holds()) {
                // Still being typed in: leaving it goes on from here.
                if (!samePart(now, box.left)) return
                box.made = { ...box.made, ...now, version: await commitPart(token, box.made.id, box.made.version, now) }
                showPartInLists(queryClient, box.made)
            }
            learn(box.made)
            newParts.current.delete(api)
            api.update({ type: 'part', partId: box.made.id, version: null })
        } catch (error) {
            console.error('Failed to create the part', error)
            showToast(error instanceof ServerMessageError ? error.message : t('instructionsPage.sheet.partFailed'))
        } finally {
            box.busy = false
        }
    }, [getAccessTokenSilently, learn, queryClient, showToast, t])

    // ── Make this a part ────────────────────────────────────────────────────

    const renamePart = useCallback(async (partId: string, name: string) => {
        const text = knownRef.current[partId]?.latestText ?? ''
        try {
            const token = await getAccessTokenSilently()
            const current = knownRef.current[partId]?.summary.latestVersion ?? 1
            const version = await commitPart(token, partId, current, { name, text })
            rename(partId, name, version)
            const listed = cachedPart(queryClient, partId)
            if (listed) showPartInLists(queryClient, { ...listed, name, version, draft: null })
            // A committed instruction that follows the part has a new version of its own now.
            if (instructionId) void refreshInstructions()
        } catch (error) {
            console.error('Failed to rename the part', error)
            if (!noticeSaid(error)) showToast(t('instructionsPage.sheet.renameFailed'))
        }
    }, [getAccessTokenSilently, rename, instructionId, refreshInstructions, queryClient, showToast, t])

    const makePart = useCallback(async (selected: string) => {
        const handle = editor.current
        const text = selected.trim()
        if (!handle || !text) return
        const name = nameFromText(text) || t('instructionsPage.untitled')
        const placeholder: NewPartBlock = { type: 'newpart', name, text }
        if (handle.replaceSelectionWithPart(placeholder) === null) return
        setSelection(null)
        setNaming({ target: placeholder, value: name, original: name })
        try {
            const created = await createPart(await getAccessTokenSilently(), {
                name, text, ...(instructionId ? { fromInstructionId: instructionId } : {}),
            })
            learn(created)
            showPartInLists(queryClient, created)
            apiOf(block => block === placeholder)?.update({ type: 'part', partId: created.id, version: null })
            const pending = renameAfterCreate.current
            renameAfterCreate.current = null
            setNaming(current => (current && current.target === placeholder ? { ...current, target: created.id } : current))
            if (pending && pending !== name) await renamePart(created.id, pending)
            showToast(t('instructionsPage.sheet.partMade', { name: pending || namingRef.current?.value || name }))
        } catch (error) {
            console.error('Failed to make the part', error)
            apiOf(block => block === placeholder)?.replaceWithText(text)
            setNaming(null)
            showToast(error instanceof ServerMessageError ? error.message : t('instructionsPage.sheet.partFailed'))
        }
    }, [apiOf, getAccessTokenSilently, instructionId, learn, queryClient, renamePart, showToast, t])

    const finishNaming = useCallback(() => {
        const current = namingRef.current
        if (!current) return
        setNaming(null)
        const value = current.value.trim()
        if (!value || value === current.original) return
        if (typeof current.target === 'string') void renamePart(current.target, value)
        else renameAfterCreate.current = value
    }, [renamePart])

    const setNamingValue = useCallback((value: string) => {
        setNaming(current => (current ? { ...current, value } : current))
    }, [])

    // ── What the server refused, and parts asked for from elsewhere ────────

    useEffect(() => {
        if (!(commitFailure instanceof ServerMessageError) || commitFailure.code !== 'PART_NOT_FOUND') return
        const { partId, name } = commitFailure.params ?? {}
        const gone = blocksRef.current.find((block): block is PartBlock => block.type === 'part'
            && (partId ? block.partId === partId : knownRef.current[block.partId]?.summary.name === name))
        if (!gone) return
        const frozen = knownRef.current[gone.partId]?.frozen ?? savedTextOf(knownRef.current, gone)
        apiOf(block => block === gone)?.replaceWithText(frozen)
        showToast(t('instructionsPage.sheet.partGone', { name: knownRef.current[gone.partId]?.summary.name || name || t('instructionsPage.reason.aPart') }))
    }, [commitFailure, apiOf, showToast, t])

    const addPartDone = useRef<string | null>(null)
    useEffect(() => {
        if (!addPart || !editable || addPartDone.current === addPart.partId) return
        addPartDone.current = addPart.partId
        void (async () => {
            try {
                const found = await getPart(await getAccessTokenSilently(), addPart.partId)
                learn(found)
                if (!blocksRef.current.some(block => block.type === 'part' && block.partId === found.id)) {
                    const block: PartBlock = { type: 'part', partId: found.id, version: addPart.version }
                    editor.current?.insertPartAt('end', block)
                    setHighlighted(block)
                }
            } catch (error) {
                console.error('Failed to add the part', error)
                showToast(t('instructionsPage.sheet.partsFailed'))
            } finally {
                onAddPartDone?.()
            }
        })()
    }, [addPart, editable, getAccessTokenSilently, learn, onAddPartDone, showToast, t])

    // ── Starters ────────────────────────────────────────────────────────────

    const templatesQuery = useQuery({
        queryKey: [INSTRUCTION_TEMPLATES_QUERY_KEY],
        queryFn: async () => getInstructionTemplates(await getAccessTokenSilently()),
        enabled: isAuthenticated && starterMenu?.kind === 'templates',
        staleTime: Infinity,
        retry: false,
    })

    const startFrom = useCallback((source: InstructionResponse) => {
        learnInstructionParts(source.parts)
        const name = snapshotRef.current.name
        onChange?.({ name: name.trim() ? name : source.name, blocks: blocksOf(source) })
        setStarterMenu(null)
        setStarterQuery('')
    }, [learnInstructionParts, onChange])

    const starterSources = starterMenu?.kind === 'templates'
        ? templatesQuery.data?.instructions ?? []
        : ownInstructions.filter(item => item.role === 'OWNER' && item.version > 0 && item.id !== instructionId)
    const starterItems = starterSources.filter(item => matches(item, starterQuery)).map(instructionItem)
    const starterGroup = {
        items: starterItems,
        loading: starterMenu?.kind === 'templates' && templatesQuery.isPending,
        empty: starterItems.length === 0 && !(starterMenu?.kind === 'templates' && (templatesQuery.isPending || templatesQuery.isError)),
        hint: starterMenu?.kind === 'templates' && templatesQuery.isError ? t('instructionsPage.sheet.templatesFailed') : undefined,
    }

    // ── The sheet ───────────────────────────────────────────────────────────

    const boxLabels = useMemo(() => partBoxLabels(t), [t])
    const pickerLabels = useMemo(() => partPickerLabels(t), [t])
    const context = useMemo<SheetContextValue>(() => ({
        known,
        boxLabels,
        editable,
        record,
        highlighted,
        naming,
        setNamingValue,
        finishNaming,
        openPart: partId => navigate(partPath(partId)),
        createNewPart,
    }), [known, boxLabels, editable, record, highlighted, naming, setNamingValue, finishNaming, navigate, createNewPart])

    const blank = isBlankSnapshot(snapshot)
    const boxes = partBlockCount(snapshot.blocks)
    const waiting = emptyNewParts(snapshot.blocks).length > 0

    return (
        <SheetContext.Provider value={context}>
            <article className={styles.sheet} ref={scopeRef as React.RefObject<HTMLElement>} data-testid={testId}>
                <input
                    className={styles.title}
                    value={snapshot.name}
                    placeholder={t('instructionsPage.sheet.titlePlaceholder')}
                    aria-label={t('instructionsPage.sheet.titleLabel')}
                    readOnly={!editable}
                    onChange={event => onChange?.({ ...snapshotRef.current, name: event.target.value })}
                    data-testid={`${testId}-title`}
                />
                <p className={styles.meta} data-testid={`${testId}-meta`}>{meta}</p>
                <BlockEditor
                    ref={editor}
                    value={snapshot.blocks}
                    onChange={blocks => onChange?.({ ...snapshotRef.current, blocks })}
                    renderPart={renderPart}
                    partText={partText}
                    placeholder={t('instructionsPage.sheet.placeholder')}
                    readOnly={!editable}
                    labels={{ editor: t('instructionsPage.sheet.editorLabel') }}
                    onRemoveRequest={index => {
                        const block = blocksRef.current[index]
                        if (!block || block.type === 'text') return
                        editor.current?.partApi(index)?.replaceWithText(partText(block))
                    }}
                    onSlash={editable && isAuthenticated ? (query, rect) => {
                        // The picker searches what follows the `/` once typing pauses; it opens on what's there.
                        if (picker?.kind !== 'slash') setPickerQuery(query)
                        setPicker(current => (current?.kind === 'slash' ? { kind: 'slash', rect: rect ?? current.rect } : { kind: 'slash', rect }))
                        setSlashQuery(query)
                    } : undefined}
                    onSlashCancel={() => {
                        setPicker(current => (current?.kind === 'slash' ? null : current))
                        setPickerQuery('')
                        setSlashQuery('')
                    }}
                    onSelectionChange={editable ? (range, text, rect) => {
                        caretKnown.current = true
                        setSelection(text.trim() ? { text, range, rect } : null)
                    } : undefined}
                    className={styles.editor}
                    data-testid={`${testId}-editor`}
                />
                {editable && isAuthenticated && (
                    <SelectionPill<TextEditorSelectionRange>
                        scopeRef={scopeRef}
                        label={t('instructionsPage.sheet.makePart')}
                        icon={ICONS.LINK}
                        selection={selection}
                        onPick={text => void makePart(text)}
                        data-testid={`${testId}-make-part`}
                    />
                )}
                {editable && blank ? (
                    <div className={styles.starters} data-testid={`${testId}-starters`}>
                        {isAuthenticated && (
                            <PillButton
                                variant="secondary"
                                size="sm"
                                icon={ICONS.PLUS}
                                label={t('instructionsPage.sheet.addPart')}
                                onClick={event => setPicker({ kind: 'button', anchor: event.currentTarget })}
                                data-testid={`${testId}-starter-part`}
                            />
                        )}
                        <PillButton
                            variant="secondary"
                            size="sm"
                            label={t('instructionsPage.sheet.startFromTemplate')}
                            onClick={event => setStarterMenu({ kind: 'templates', anchor: event.currentTarget })}
                            data-testid={`${testId}-starter-template`}
                        />
                        <PillButton
                            variant="secondary"
                            size="sm"
                            label={t('instructionsPage.sheet.copyInstruction')}
                            onClick={event => setStarterMenu({ kind: 'copy', anchor: event.currentTarget })}
                            data-testid={`${testId}-starter-copy`}
                        />
                    </div>
                ) : (
                    <div className={styles.foot} data-testid={`${testId}-foot`}>
                        {words > 0 && (
                            <span data-testid={`${testId}-words`}>
                                {t('instructionsPage.sheet.words', { count: words })}
                                {boxes > 0 ? ` · ${t('instructionsPage.sheet.parts', { count: boxes })}` : ''}
                            </span>
                        )}
                        <span className={styles.footSpacer} />
                        {waiting && <span className={styles.warning} data-testid={`${testId}-new-part-empty`}>{t('instructionsPage.sheet.newPartEmpty')}</span>}
                        {editable && isAuthenticated && !waiting && boxes === 0 && <span className={styles.hint}>{t('instructionsPage.sheet.slashHint')}</span>}
                        {editable && isAuthenticated && (
                            <PillButton
                                variant="secondary"
                                size="sm"
                                icon={ICONS.PLUS}
                                label={t('instructionsPage.sheet.addPart')}
                                onClick={event => setPicker({ kind: 'button', anchor: event.currentTarget })}
                                data-testid={`${testId}-add-part`}
                            />
                        )}
                    </div>
                )}
                {picker && (
                    <PartPicker
                        anchor={picker.kind === 'button' ? picker.anchor : picker.rect ?? scopeRef.current ?? document.body}
                        groups={groups}
                        query={picker.kind === 'slash' ? slashQuery : undefined}
                        onSearch={setPickerQuery}
                        onPick={pick}
                        onBrowse={accountHint ? undefined : () => navigate(`${LIBRARY_PATH}?addTo=${encodeURIComponent(instructionId ?? 'new')}`)}
                        onNew={newPart}
                        onClose={closePicker}
                        labels={pickerLabels}
                        data-testid="part-picker"
                    />
                )}
                {starterMenu && (
                    <PartPicker
                        anchor={starterMenu.anchor}
                        groups={starterMenu.kind === 'templates' ? { library: starterGroup } : { mine: starterGroup }}
                        onSearch={setStarterQuery}
                        onPick={item => {
                            const source = starterSources.find(candidate => candidate.id === item.id)
                            if (source) startFrom(source)
                        }}
                        onClose={() => {
                            setStarterMenu(null)
                            setStarterQuery('')
                        }}
                        labels={starterMenu.kind === 'templates'
                            ? { ...pickerLabels, menu: t('instructionsPage.sheet.templates'), library: t('instructionsPage.sheet.templates'), searchPlaceholder: t('instructionsPage.sheet.searchTemplates'), emptyLibrary: t('instructionsPage.sheet.noTemplates') }
                            : { ...pickerLabels, menu: t('instructionsPage.sheet.yourInstructions'), mine: t('instructionsPage.sheet.yourInstructions'), searchPlaceholder: t('instructionsPage.sheet.searchInstructions'), emptyMine: t('instructionsPage.sheet.noInstructionsToCopy') }}
                        data-testid={starterMenu.kind === 'templates' ? 'template-picker' : 'copy-picker'}
                    />
                )}
            </article>
        </SheetContext.Provider>
    )
}
