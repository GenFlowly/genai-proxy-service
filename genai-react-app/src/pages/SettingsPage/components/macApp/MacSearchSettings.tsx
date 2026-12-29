import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton, SettingsCard, SettingsRow, StatusPill, ToggleRow } from '@genflowly/component-library'
import i18n from '../../../../i18n'
import { useToast } from '../../../../context/ToastContext'
import { localTime } from '../../../../utils/serverMessage'
import { MacEmbeddingSetting, MacSearchBridge, MacSearchChunkKind, MacSearchModel, MacSearchStatus, searchBridge } from '../../../../utils/macBridge'
import { SettingsFrame } from '../SettingsFrame'
import { useSettingsShell } from '../../SettingsShellContext'
import styles from './MacAppPages.module.scss'

const KEY = 'settingsPage.macSearch'
const KINDS: MacSearchChunkKind[] = ['turn', 'message', 'note']

const formatBytes = (bytes: number): string => {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`
    return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** The page's own wording of a search error code, else the code itself. */
export function searchErrorText(code: string): string {
    const key = `${KEY}.errors.${code}`
    return i18n.exists(key) ? i18n.t(key) : code
}

/** The phase as the page says it: an idle index with everything in is up to date. */
export function phaseKey(status: MacSearchStatus): string {
    if (status.phase === 'idle' && status.chunks.indexed >= status.chunks.total) return `${KEY}.phase.upToDate`
    return `${KEY}.phase.${status.phase}`
}

/**
 * Mac app › Search (UA-472): where the local search index stands, chunks indexed in all and per
 * kind, the running pass's progress, Index now and Pause or Resume, and the embedding models on
 * this Mac with the active one, and the switch that embeds with the account's own key. Everything
 * comes through the Mac app's bridge; the status follows the app's events while the page is open.
 */
export function MacSearchSettings(): React.ReactElement {
    const { t } = useTranslation()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const bridge = searchBridge()

    const [status, setStatus] = useState<MacSearchStatus | null>(null)
    const [embedding, setEmbedding] = useState<MacEmbeddingSetting | null>(null)
    const [loading, setLoading] = useState(true)
    const [failed, setFailed] = useState(false)
    const [busy, setBusy] = useState<string | null>(null)

    const load = useCallback(async () => {
        if (!bridge) {
            setLoading(false)
            return
        }
        try {
            setFailed(false)
            const setting = bridge.getEmbeddingSetting?.().catch(() => null) ?? null
            setStatus(await bridge.searchStatus())
            setEmbedding(await setting)
        } catch (error) {
            console.error(error)
            setFailed(true)
        } finally {
            setLoading(false)
        }
    }, [bridge])

    useEffect(() => {
        void load()
    }, [load])

    useEffect(() => {
        if (!bridge) return
        return bridge.onSearchStatus(next => setStatus(next))
    }, [bridge])

    /** One bridge call, the status it answers kept, a toast when the Mac app refused. */
    const run = async (what: string, call: (mac: MacSearchBridge) => Promise<MacSearchStatus | void>) => {
        if (!bridge) return
        setBusy(what)
        try {
            const next = await call(bridge)
            if (next) setStatus(next)
        } catch (error) {
            console.error(error)
            showToast(t(`${KEY}.errorToast`))
        } finally {
            setBusy(null)
        }
    }

    const indexNow = () => run('index', async mac => {
        await mac.indexNow()
        showToast(t(`${KEY}.indexNowToast`))
    })
    const pause = () => run('pause', mac => mac.pauseIndexing())
    const resume = () => run('resume', mac => mac.resumeIndexing())
    const use = (model: MacSearchModel) => run(`use-${model.id}`, async mac => {
        const next = await mac.setActiveModel(model.id)
        showToast(t(`${KEY}.modelSwitchedToast`, { model: model.id }))
        return next
    })

    const switchAccountKey = (on: boolean) => run('account-key', async mac => {
        if (mac.setEmbeddingSetting) setEmbedding(await mac.setEmbeddingSetting(on))
    })

    const size = narrow ? 'lg' : 'md'
    const ready = !loading && !failed
    const knowledge = [
        { title: t(`${KEY}.whatTitle`), text: t(`${KEY}.whatText`) },
        { title: t(`${KEY}.whenTitle`), text: t(`${KEY}.whenText`) },
    ]
    const working = status?.phase === 'indexing' || status?.phase === 'embedding'
    const pausedByUser = !!status?.pausedBy.includes('user')
    const statusText = ready && status ? t(phaseKey(status)) : undefined
    const phasePill = status ? (
        <StatusPill kind={status.lastError ? 'warn' : status.phase === 'paused' ? 'neutral' : working ? 'neutral' : 'ok'} data-testid="mac-search-phase">
            {t(phaseKey(status))}
        </StatusPill>
    ) : undefined

    const progressText = (progress: NonNullable<MacSearchStatus['progress']>): string => {
        const head = t(`${KEY}.progressOf`, { done: progress.done, total: progress.total })
        if (progress.etaSeconds == null) return head
        const eta = progress.etaSeconds < 60 ? t(`${KEY}.progressSoon`) : t(`${KEY}.progressEta`, { minutes: Math.ceil(progress.etaSeconds / 60) })
        return `${head} · ${eta}`
    }

    return (
        <SettingsFrame page="mac-search" knowledge={knowledge} statusText={statusText} status={statusText ? phasePill : undefined}>
            {loading ? (
                <p className={styles.empty}>{t(`${KEY}.loading`)}</p>
            ) : !bridge ? (
                <SettingsCard aria-label={t('settingsPage.nav.macSearch')} data-testid="mac-search-update">
                    <p className={styles.empty}>{t(`${KEY}.update`)}</p>
                </SettingsCard>
            ) : failed || !status ? (
                <SettingsCard aria-label={t('settingsPage.nav.macSearch')} data-testid="mac-search-error">
                    <p className={styles.empty}>{t(`${KEY}.loadError`)}</p>
                    <div>
                        <PillButton label={t(`${KEY}.retry`)} variant="secondary" size={size} onClick={() => void load()} data-testid="mac-search-retry" />
                    </div>
                </SettingsCard>
            ) : (
                <>
                    <SettingsCard title={t(`${KEY}.indexCard`)} pills={phasePill} data-testid="mac-search-index">
                        <SettingsRow
                            label={t(`${KEY}.indexed`)}
                            action={<span className={styles.meta} data-testid="mac-search-indexed">{t(`${KEY}.indexedOf`, { indexed: status.chunks.indexed, total: status.chunks.total })}</span>}
                            stackOnNarrow={false}
                        >
                            {(status.pausedBy.length > 0 || status.semantic === 'paused_offline') && (
                                <span className={styles.pills}>
                                    {status.semantic === 'paused_offline' && (
                                        <StatusPill kind="neutral" data-testid="mac-search-offline">{t(`${KEY}.pausedOffline`)}</StatusPill>
                                    )}
                                    {status.pausedBy.map(reason => (
                                        <StatusPill key={reason} kind="neutral" data-testid={`mac-search-paused-${reason}`}>{t(`${KEY}.pausedBy.${reason}`)}</StatusPill>
                                    ))}
                                </span>
                            )}
                        </SettingsRow>
                        {KINDS.map(kind => (
                            <SettingsRow
                                key={kind}
                                label={t(`${KEY}.kinds.${kind}`)}
                                action={<span className={styles.meta} data-testid={`mac-search-kind-${kind}`}>{t(`${KEY}.kindOf`, status.chunks.byKind[kind])}</span>}
                                stackOnNarrow={false}
                            />
                        ))}
                        <SettingsRow
                            label={t(`${KEY}.lastIndexed`)}
                            action={<span className={styles.meta} data-testid="mac-search-last-indexed">{status.lastIndexedAt ? localTime(status.lastIndexedAt) : t(`${KEY}.never`)}</span>}
                            stackOnNarrow={false}
                        />
                        {status.progress && (
                            <SettingsRow
                                label={t(`${KEY}.progress`)}
                                action={<span className={styles.meta} data-testid="mac-search-progress">{progressText(status.progress)}</span>}
                                stackOnNarrow={false}
                            >
                                <div
                                    className={styles.progress}
                                    role="progressbar"
                                    aria-valuemin={0}
                                    aria-valuemax={status.progress.total}
                                    aria-valuenow={status.progress.done}
                                    aria-label={t(`${KEY}.progress`)}
                                >
                                    <div className={styles.progressFill} style={{ width: `${status.progress.total ? Math.round((status.progress.done / status.progress.total) * 100) : 0}%` }} />
                                </div>
                            </SettingsRow>
                        )}
                        {status.lastError && (
                            <SettingsRow
                                label={t(`${KEY}.lastError`)}
                                action={<span className={styles.meta} data-testid="mac-search-last-error">{searchErrorText(status.lastError)}</span>}
                                stackOnNarrow={false}
                            />
                        )}
                        <SettingsRow
                            label={t(`${KEY}.indexNow`)}
                            description={t(`${KEY}.indexNowHint`)}
                            action={(
                                <PillButton
                                    label={t(working ? `${KEY}.indexing` : `${KEY}.indexNow`)}
                                    size="sm"
                                    disabled={working || status.phase === 'paused' || busy !== null}
                                    onClick={() => void indexNow()}
                                    data-testid="mac-search-index-now"
                                />
                            )}
                        />
                        <SettingsRow
                            label={t(pausedByUser ? `${KEY}.resume` : `${KEY}.pause`)}
                            description={t(pausedByUser ? `${KEY}.resumeHint` : `${KEY}.pauseHint`)}
                            action={pausedByUser ? (
                                <PillButton label={t(`${KEY}.resume`)} variant="secondary" size="sm" disabled={busy !== null} onClick={() => void resume()} data-testid="mac-search-resume" />
                            ) : (
                                <PillButton label={t(`${KEY}.pause`)} variant="secondary" size="sm" disabled={busy !== null} onClick={() => void pause()} data-testid="mac-search-pause" />
                            )}
                        />
                    </SettingsCard>

                    <SettingsCard title={t(`${KEY}.modelCard`)} data-testid="mac-search-models">
                        {status.models.length === 0 ? (
                            <p className={styles.empty} data-testid="mac-search-no-model">{t(`${KEY}.noModel`)}</p>
                        ) : status.models.map(model => (
                            <SettingsRow
                                key={model.id}
                                label={model.id}
                                description={[formatBytes(model.sizeBytes), t(`${KEY}.modelOrigin.${model.origin}`), `${model.dims}d`].filter(Boolean).join(' · ')}
                                action={model.active ? undefined : (
                                    <PillButton
                                        label={t(`${KEY}.modelUse`)}
                                        variant="secondary"
                                        size="sm"
                                        disabled={busy !== null}
                                        onClick={() => void use(model)}
                                        data-testid={`mac-search-use-${model.id}`}
                                    />
                                )}
                                data-testid={`mac-search-model-${model.id}`}
                            >
                                {model.active && (
                                    <span className={styles.pills}>
                                        <StatusPill kind="ok">{t(`${KEY}.modelActive`)}</StatusPill>
                                        {status.model?.ready && <StatusPill kind="neutral" data-testid="mac-search-model-loaded">{t(`${KEY}.modelLoaded`)}</StatusPill>}
                                    </span>
                                )}
                            </SettingsRow>
                        ))}
                        {embedding && (embedding.hasKey || embedding.useAccountKey) && (
                            <ToggleRow
                                label={t(`${KEY}.accountKey`)}
                                description={t(`${KEY}.accountKeyHint`)}
                                checked={embedding.useAccountKey}
                                disabled={busy !== null}
                                onChange={on => void switchAccountKey(on)}
                                data-testid="mac-search-account-key"
                            />
                        )}
                    </SettingsCard>
                </>
            )}
        </SettingsFrame>
    )
}
