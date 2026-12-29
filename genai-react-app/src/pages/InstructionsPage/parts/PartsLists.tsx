import React, { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { MenuSearchField, PillButton } from '@genflowly/component-library'
import InstructionPickerModal from '../../../components/common/InstructionPickerModal/InstructionPickerModal'
import { ICONS } from '../../../constants/icons'
import { useAuth } from '../../../context/AuthContext'
import { PART_SEARCH_QUERY_KEY } from '../../../hooks/queries/queryKeys'
import { usePartsList } from '../../../hooks/queries/useParts'
import { PartResponse } from '../../../models/part.models'
import { listParts, searchParts } from '../../../services/partService'
import { ServerMessageError } from '../../../utils/serverMessage'
import { NEW_INSTRUCTION_PATH, NEW_PART_PATH, instructionPath, partPath } from '../instructionPaths'
import { readerVisibility } from '../partInfo'
import { AccountHint, useAccountHint } from '../../../components/common/AccountHint/AccountHint'
import SearchNotice from '../../../components/common/SearchNotice/SearchNotice'
import pageStyles from '../InstructionsPage.module.scss'
import styles from './PartPages.module.scss'

const PREVIEW_CHARS = 140
const SEARCH_DEBOUNCE_MS = 250
const LIBRARY_SEARCH_LIMIT = 50
// An account without a vector store can't search; the loaded list is filtered instead.
const SEARCH_NOT_SET_UP = ['SEARCH_NOT_CONFIGURED', 'EMBEDDING_KEY_MISSING']

/** Where a part goes once someone picks an instruction for it. */
function usePlacePart() {
    const navigate = useNavigate()
    return (instructionId: string | 'new', part: PartResponse, pinned: boolean) => {
        const query = { addPart: part.id, ...(pinned ? { pin: String(part.version) } : {}) }
        navigate(instructionId === 'new'
            ? `${NEW_INSTRUCTION_PATH}?${new URLSearchParams(query)}`
            : instructionPath(instructionId, '', query))
    }
}

/** One part in a list: its name (opening its page), whose it is, its version, and the start of its text. */
function PartRow({ part, actions }: { part: PartResponse; actions: React.ReactNode }) {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const owner = readerVisibility(part.role, part.visibility) === 'yours'
        ? t('instructionsPage.lists.yours')
        : t('instructionsPage.lists.by', { name: part.creatorName || t('moderation.theOwner') })
    const meta = [
        owner,
        t(`instructionsPage.lists.visibility.${part.visibility}`),
        part.version > 0 ? t('instructionsPage.row.version', { version: part.version }) : t('instructionsPage.row.draft'),
    ].join(' · ')
    return (
        <li className={styles.item} data-testid={`part-row-${part.id}`}>
            <span className={styles.itemText}>
                <button type="button" className={styles.itemName} onClick={() => navigate(partPath(part.id))} data-testid={`part-row-${part.id}-open`}>
                    {part.name || t('instructionsPage.part.untitled')}
                </button>
                <span className={styles.itemMeta}>{meta}</span>
                {part.text && <span className={styles.itemPreview}>{part.text.slice(0, PREVIEW_CHARS)}</span>}
            </span>
            <span className={styles.itemActions}>{actions}</span>
        </li>
    )
}

/** Use in an instruction: the picker of the caller's instructions. */
function UseInInstruction({ part, pinned }: { part: PartResponse; pinned: boolean }) {
    const { t } = useTranslation()
    const place = usePlacePart()
    const [open, setOpen] = useState(false)
    if (part.version === 0) return null
    return (
        <>
            <PillButton
                variant="secondary"
                size="sm"
                label={t('instructionsPage.lists.useInInstruction')}
                onClick={() => setOpen(true)}
                data-testid={`part-row-${part.id}-use`}
            />
            <InstructionPickerModal
                isOpen={open}
                title={t('instructionsPage.partPage.chooseInstruction')}
                onClose={() => setOpen(false)}
                onSelect={instruction => {
                    setOpen(false)
                    place(instruction.id, part, pinned)
                }}
            />
        </>
    )
}

function ListBody({ parts, loading, failed, empty, pinned, addTo }: {
    parts: PartResponse[]
    loading: boolean
    failed: boolean
    empty: string
    pinned: boolean
    addTo?: string | null
}) {
    const { t } = useTranslation()
    const place = usePlacePart()
    if (failed && parts.length === 0) return <p className={pageStyles.state}>{t('instructionsPage.lists.loadFailed')}</p>
    if (loading && parts.length === 0) return <p className={pageStyles.state}>{t('instructionsPage.loading')}</p>
    if (parts.length === 0) return <p className={pageStyles.state} data-testid="parts-empty">{empty}</p>
    return (
        <ul className={styles.list} data-testid="parts-list-rows">
            {parts.map(part => (
                <PartRow
                    key={part.id}
                    part={part}
                    actions={(
                        <>
                            {addTo && part.version > 0 && (
                                <PillButton
                                    size="sm"
                                    label={t('instructionsPage.lists.addToInstruction')}
                                    onClick={() => place(addTo, part, pinned)}
                                    data-testid={`part-row-${part.id}-add`}
                                />
                            )}
                            <UseInInstruction part={part} pinned={pinned} />
                        </>
                    )}
                />
            ))}
        </ul>
    )
}

/**
 * The caller's own parts, or the parts shared with them by name. A part
 * used from here follows its latest version.
 */
export function PartsListView({ scope }: { scope: 'mine' | 'shared' }): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { getAccessTokenSilently } = useAuth()
    const { hint, local } = useAccountHint()
    const accountOnly = scope === 'shared' && !!hint
    const first = usePartsList(scope, !accountOnly)
    const [more, setMore] = useState<{ parts: PartResponse[]; cursor: string | null } | null>(null)
    const [loadingMore, setLoadingMore] = useState(false)
    useEffect(() => setMore(null), [first.data])
    const parts = [...(first.data?.parts ?? []), ...(more?.parts ?? [])]
    const cursor = more ? more.cursor : first.data?.nextCursor ?? null

    const showMore = async () => {
        if (!cursor) return
        setLoadingMore(true)
        try {
            const page = await listParts(await getAccessTokenSilently(), scope, { cursor })
            setMore(current => ({ parts: [...(current?.parts ?? []), ...page.parts], cursor: page.nextCursor ?? null }))
        } catch (error) {
            console.error('Failed to load more parts', error)
        } finally {
            setLoadingMore(false)
        }
    }

    return (
        <section className={pageStyles.panelContent} aria-label={t(`instructionsPage.lists.${scope}Title`)} data-testid={`parts-${scope}`}>
            <div className={styles.listHead}>
                <h2 className={styles.listTitle}>{t(`instructionsPage.lists.${scope}Title`)}</h2>
                {scope === 'mine' && (
                    <PillButton
                        size="sm"
                        icon={ICONS.PLUS}
                        label={t('instructionsPage.part.newPart')}
                        onClick={() => navigate(NEW_PART_PATH)}
                        data-testid="parts-new-part"
                    />
                )}
            </div>
            <p className={pageStyles.panelIntro}>{t(`instructionsPage.lists.${scope}Intro`)}</p>
            {accountOnly && hint ? <AccountHint hint={hint} local={local} /> : (
                <ListBody
                    parts={parts}
                    loading={first.isPending}
                    failed={first.isError}
                    empty={t(`instructionsPage.lists.empty.${scope}`)}
                    pinned={false}
                />
            )}
            {cursor && (
                <PillButton variant="secondary" size="sm" label={t('instructionsPage.lists.showMore')} onClick={showMore} disabled={loadingMore} data-testid="parts-show-more" />
            )}
        </section>
    )
}

/**
 * The Library: every public part, searched by meaning on the server (or by
 * name on the page when the account's search isn't set up). A part used
 * from here is pinned to the version picked, so nobody else's later edit
 * reaches an instruction unasked. Arriving from a sheet (`addTo`), each row
 * offers Add to this instruction.
 */
export function LibraryView({ addTo }: { addTo: string | null }): React.ReactElement {
    const { t } = useTranslation()
    const { getAccessTokenSilently, isAuthenticated, customerId, cacheVersions, customerInstructions } = useAuth()
    const { hint, local } = useAccountHint()
    const [query, setQuery] = useState('')
    const addingTo = !addTo ? null
        : addTo === 'new' ? t('instructionsPage.newInstruction')
            : customerInstructions.find(instruction => instruction.id === addTo)?.name || t('instructionsPage.untitled')
    const [debounced, setDebounced] = useState('')
    useEffect(() => {
        const timer = setTimeout(() => setDebounced(query.trim()), SEARCH_DEBOUNCE_MS)
        return () => clearTimeout(timer)
    }, [query])
    const all = usePartsList('library', !hint)
    const search = useQuery({
        queryKey: [PART_SEARCH_QUERY_KEY, customerId, 'library-page', debounced, cacheVersions?.parts ?? null],
        queryFn: async () => {
            try {
                return await searchParts(await getAccessTokenSilently(), debounced, 'library', LIBRARY_SEARCH_LIMIT)
            } catch (error) {
                if (error instanceof ServerMessageError && error.status === 409 && SEARCH_NOT_SET_UP.includes(error.code ?? '')) return null
                throw error
            }
        },
        enabled: isAuthenticated && debounced !== '' && !hint,
        staleTime: Infinity,
        retry: false,
    })
    const parts = useMemo(() => {
        if (!debounced) return all.data?.parts ?? []
        if (search.data) return search.data.parts
        if (search.data === null) {
            const needle = debounced.toLowerCase()
            return (all.data?.parts ?? []).filter(part => part.name.toLowerCase().includes(needle) || part.text.toLowerCase().includes(needle))
        }
        return []
    }, [debounced, search.data, all.data])

    return (
        <section className={pageStyles.panelContent} aria-label={t('instructionsPage.lists.libraryTitle')} data-testid="parts-library">
            <div className={styles.listHead}>
                <h2 className={styles.listTitle}>{t('instructionsPage.lists.libraryTitle')}</h2>
            </div>
            <p className={pageStyles.panelIntro}>{t('instructionsPage.lists.libraryIntro')}</p>
            {addingTo && <p className={pageStyles.panelIntro} data-testid="parts-library-adding-to">{t('instructionsPage.partsList.addingTo', { name: addingTo })}</p>}
            {hint ? <AccountHint hint={hint} local={local} /> : (
                <>
                    <div className={styles.search}>
                        <MenuSearchField
                            value={query}
                            onChange={setQuery}
                            placeholder={t('instructionsPage.lists.searchLibrary')}
                            clearLabel={t('layout.mobileMenu.clearSearch')}
                            variant="sidebar"
                            data-testid="library-search"
                        />
                    </div>
                    {debounced && !search.isFetching && <SearchNotice notice={search.data?.notice} />}
                    <ListBody
                        parts={parts}
                        loading={debounced ? search.isFetching && search.data === undefined : all.isPending}
                        failed={debounced ? search.isError : all.isError}
                        empty={t(debounced ? 'instructionsPage.lists.empty.noMatches' : 'instructionsPage.lists.empty.library')}
                        pinned
                        addTo={addTo}
                    />
                </>
            )}
        </section>
    )
}
