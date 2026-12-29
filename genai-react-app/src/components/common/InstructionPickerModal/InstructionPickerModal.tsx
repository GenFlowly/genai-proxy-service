import React, { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../../../context/AuthContext'
import { Grid, GridCol, Modal, InputTextWithHint, InstructionTile, ScrollArea } from '@genflowly/component-library'
import { searchInstructions, getRecentInstructions } from '../../../services/instructionService'
import { SearchError, isSearchNotConfigured, searchSetupMessageKey, searchSetupPath } from '../../../services/searchError'
import { InstructionResponse } from '../../../models/instruction.models'
import { loadRecentInstructionsCache, saveRecentInstructionsCache } from './recentInstructionsCache'
import SearchNotice from '../SearchNotice/SearchNotice'
import styles from './InstructionPickerModal.module.scss'

const SEARCH_DEBOUNCE_MS = 300
const RECENT_LIMIT = 3

interface InstructionPickerModalProps {
    isOpen: boolean
    onClose: () => void
    onSelect: (instruction: InstructionResponse) => void
    /** The modal's title, when the host's flow names it; "Choose Instruction" otherwise. */
    title?: string
}

export default function InstructionPickerModal({
    isOpen,
    onClose,
    onSelect,
    title,
}: InstructionPickerModalProps) {
    const { t } = useTranslation()
    const { getAccessTokenSilently, customerId, isAuthenticated, isSignedOut } = useAuth()

    const [query, setQuery] = useState('')
    const [recent, setRecent] = useState<InstructionResponse[]>([])
    const [results, setResults] = useState<InstructionResponse[]>([])
    const [isLoading, setIsLoading] = useState(false)
    const [hasError, setHasError] = useState(false)
    const [setupError, setSetupError] = useState<SearchError | null>(null)
    const [notice, setNotice] = useState<string | null>(null)

    const isSearching = query.trim().length > 0

    // Load the recently used instructions whenever the picker opens:
    // stale-while-revalidate — paint the last known list immediately (if
    // any), then refresh from the API in the background
    useEffect(() => {
        if (!isOpen) return
        setQuery('')
        setResults([])
        setHasError(false)
        setSetupError(null)
        setNotice(null)
        if (isSignedOut) return
        const cached = loadRecentInstructionsCache(customerId)
        if (cached) setRecent(cached)
        let cancelled = false
        void (async () => {
            setIsLoading(true)
            try {
                const token = await getAccessTokenSilently()
                const response = await getRecentInstructions(token, RECENT_LIMIT)
                if (!cancelled) {
                    setRecent(response.instructions)
                    saveRecentInstructionsCache(customerId, response.instructions)
                }
            } catch (error) {
                console.error('Failed to load recent instructions', error)
                // Keep showing the stale list; only surface the error when
                // there is nothing to show instead
                if (!cancelled && !cached) setHasError(true)
            } finally {
                if (!cancelled) setIsLoading(false)
            }
        })()
        return () => { cancelled = true }
        // getAccessTokenSilently is intentionally omitted: it is not
        // referentially stable and would re-trigger the fetch on renders
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, customerId, isSignedOut])

    // Debounced server-side search, for signed-in users only
    useEffect(() => {
        if (!isOpen || !isSearching || !isAuthenticated) return
        let cancelled = false
        const timer = setTimeout(() => {
            void (async () => {
                setIsLoading(true)
                setHasError(false)
                setSetupError(null)
                setNotice(null)
                try {
                    const token = await getAccessTokenSilently()
                    const response = await searchInstructions(token, query.trim())
                    if (cancelled) return
                    setResults(response.instructions)
                    setNotice(response.notice ?? null)
                } catch (error) {
                    console.error('Failed to search instructions', error)
                    if (cancelled) return
                    if (isSearchNotConfigured(error)) setSetupError(error)
                    else setHasError(true)
                } finally {
                    if (!cancelled) setIsLoading(false)
                }
            })()
        }, SEARCH_DEBOUNCE_MS)
        return () => {
            cancelled = true
            clearTimeout(timer)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, isSearching, query, isAuthenticated])

    if (!isOpen) return null

    const shown = isSearching ? results : recent
    const listTitle = isSearching
        ? t('conversation.instructionPicker.searchResults')
        : t('conversation.instructionPicker.recentlyUsed')

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            title={title ?? t('conversation.instructionPicker.title')}
            maxWidth="48rem"
        >
            <div className={styles.picker}>
                <InputTextWithHint
                    placeholder={t('conversation.instructionPicker.searchPlaceholder')}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    autoFocus
                    data-testid="instruction-picker-search"
                />

                <h4 className={styles.listTitle}>{listTitle}</h4>

                {isSearching && <SearchNotice notice={notice} onLeave={onClose} />}

                {isSearching && !isAuthenticated ? (
                    <p className={styles.stateText} data-testid="instruction-picker-sign-in">
                        {t('conversation.instructionPicker.signInToSearch')}
                    </p>
                ) : isSignedOut ? (
                    <p className={styles.stateText} data-testid="instruction-picker-log-in">
                        {t('conversation.instructionPicker.pleaseLogInFirst')}
                    </p>
                ) : isSearching && setupError ? (
                    <p className={styles.stateText} data-testid="instruction-picker-not-set-up">
                        {t(searchSetupMessageKey(setupError.reason))}
                        <Link to={searchSetupPath(setupError.reason)} onClick={onClose} className={styles.stateLink}>
                            {t('common.search.openSettings')}
                        </Link>
                    </p>
                ) : hasError ? (
                    <p className={styles.stateText}>{t('conversation.instructionPicker.error')}</p>
                ) : isLoading && shown.length === 0 ? (
                    <p className={styles.stateText}>{t('conversation.instructionPicker.loading')}</p>
                ) : shown.length === 0 ? (
                    <p className={styles.stateText}>
                        {isSearching
                            ? t('conversation.instructionPicker.noResults')
                            : t('conversation.instructionPicker.noRecent')}
                    </p>
                ) : (
                    <ScrollArea className={styles.tiles}>
                        {/* Two tiles per row in the wide desktop modal, one when narrow */}
                        <Grid gap="sm" data-testid="instruction-picker-grid">
                            {shown.map(instruction => (
                                <GridCol key={instruction.id} span={12} md={6}>
                                    <InstructionTile
                                        title={instruction.name || t('common.instructionTile.untitledInstruction')}
                                        detail={instruction.instruction}
                                        icon={instruction.icon || undefined}
                                        color={instruction.color || undefined}
                                        tags={instruction.tags || undefined}
                                        version={instruction.version}
                                        onClick={() => onSelect(instruction)}
                                        data-testid={`instruction-picker-tile-${instruction.id}`}
                                    />
                                </GridCol>
                            ))}
                        </Grid>
                    </ScrollArea>
                )}
            </div>
        </Modal>
    )
}
