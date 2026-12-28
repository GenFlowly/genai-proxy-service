import React, { useMemo, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { InputSelectWithHint, SettingsCard, StatusPill, ToggleRow } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { useToast } from '../../../context/ToastContext'
import type { AIConfig } from '../../../context/AIContext'
import {
    SaveAIConfigPreferencesRequest,
    saveAIConfigPreferences,
} from '../../../services/saveAIConfigService'
import { getAiPreferences, subscribeAiPreferences } from '../../../stores/aiPreferencesStore'
import { APIKeyStatus } from '../../../models/storeCustomerVendorAPIKeys.models'
import VendorModelSelect from '../../../components/common/VendorModelSelect/VendorModelSelect'
import {
    DEFAULT_REBUILD_EVERY,
    DEFAULT_SNAPSHOT_SIZE,
    DEFAULT_SUMMARIZE_AT,
    DEFAULT_TURNS_PER_SNAPSHOT,
    REBUILD_EVERY_MAX,
    REBUILD_EVERY_MIN,
    SNAPSHOT_SIZES,
    SUMMARIZE_AT_CHOICES,
    SnapshotSize,
    TURNS_PER_SNAPSHOT_MAX,
    TURNS_PER_SNAPSHOT_MIN,
    contextSettingsOf,
    rangeOf,
} from '../../../utils/contextSettings'
import { isReplaced } from '../../../utils/changeOrder'
import { SettingsFrame } from './SettingsFrame'
import { useSettingsShell } from '../SettingsShellContext'
import styles from './ContextSettings.module.scss'

type ContextUpdate = Pick<
    SaveAIConfigPreferencesRequest['aiConfigPreferences'],
    | 'contextSnapshotsEnabled'
    | 'contextSummarizeAtPercent'
    | 'contextTurnsPerSnapshot'
    | 'contextSnapshotSize'
    | 'contextRebuildEvery'
    | 'contextSnapshotModel'
>

/** A blank model: what a save sends to go back to automatic. */
const AUTOMATIC: AIConfig = { aiVendor: '', model: '' }

const SIZE_LABEL_KEYS: Record<SnapshotSize, string> = {
    small: 'settingsPage.contextDefaults.sizeSmall',
    medium: 'settingsPage.contextDefaults.sizeMedium',
    large: 'settingsPage.contextDefaults.sizeLarge',
}

/**
 * Defaults › Context: how long conversations are kept within the model's
 * window. A running snapshot summarizes earlier turns; the user sets when it
 * stands in for them, how often and how large it is, and the model that
 * writes it. A setting nobody changed shows its default (the server reads an
 * unset one the same way); each control saves just its own field as soon as
 * it changes and falls back to the stored value after a failed save.
 */
export function ContextSettings(): React.ReactElement {
    const { t } = useTranslation()
    const { isAuthenticated, getAccessTokenSilently, aiVendorAPIKeyStatusList } = useAuth()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const preferences = useSyncExternalStore(subscribeAiPreferences, getAiPreferences)
    const [pending, setPending] = useState<ContextUpdate>({})
    // A vendor picked before its models arrived: shown, but saved only once a model is chosen.
    const [draftVendor, setDraftVendor] = useState<string | null>(null)

    const settings = contextSettingsOf({ ...preferences, ...pending })

    const save = async (update: ContextUpdate) => {
        if (!isAuthenticated) {
            showToast(t('settingsPage.contextDefaults.loginFirstToast'))
            return
        }
        setPending(prev => ({ ...prev, ...update }))
        try {
            const token = await getAccessTokenSilently()
            await saveAIConfigPreferences(token, { aiConfigPreferences: update })
        } catch (error: any) {
            if (isReplaced(error)) return
            console.error('Failed to save a context setting:', error)
            showToast(error?.message || t('settingsPage.contextDefaults.saveErrorToast'))
        } finally {
            // A newer change to the same field keeps showing until its own save ends.
            setPending(prev => {
                const next = { ...prev }
                for (const key of Object.keys(update) as (keyof ContextUpdate)[]) {
                    if (next[key] === update[key]) delete next[key]
                }
                return next
            })
        }
    }

    const keyedVendors = useMemo(
        () => aiVendorAPIKeyStatusList.filter(s => s.status === APIKeyStatus.VALID).map(s => s.aiVendor),
        [aiVendorAPIKeyStatusList]
    )
    const chosenVendor = settings.snapshotModel?.aiVendor
    // A chosen model whose key has since gone stays listed, so the picker still shows it.
    const vendors = chosenVendor && !keyedVendors.includes(chosenVendor) ? [...keyedVendors, chosenVendor] : keyedVendors

    const changeModel = (vendor: string | null, model: string) => {
        if (vendor && !model) {
            setDraftVendor(vendor)
            return
        }
        setDraftVendor(null)
        if (!vendor && !settings.snapshotModel) return
        void save({ contextSnapshotModel: vendor ? { aiVendor: vendor, model } : AUTOMATIC })
    }

    const withDefault = (label: string, isDefault: boolean) =>
        isDefault ? t('settingsPage.contextDefaults.defaultValue', { value: label }) : label

    const fields: {
        key: string
        label: string
        text: string
        value: string
        options: { label: string; value: string }[]
        onChange: (value: string) => void
    }[] = [
        {
            key: 'summarize-at',
            label: t('settingsPage.contextDefaults.summarizeAt'),
            text: t('settingsPage.contextDefaults.summarizeAtText'),
            value: String(settings.summarizeAtPercent),
            options: SUMMARIZE_AT_CHOICES.map(value => ({
                value: String(value),
                label: withDefault(t('settingsPage.contextDefaults.percent', { value }), value === DEFAULT_SUMMARIZE_AT),
            })),
            onChange: value => void save({ contextSummarizeAtPercent: Number(value) }),
        },
        {
            key: 'turns',
            label: t('settingsPage.contextDefaults.turns'),
            text: t('settingsPage.contextDefaults.turnsText'),
            value: String(settings.turnsPerSnapshot),
            options: rangeOf(TURNS_PER_SNAPSHOT_MIN, TURNS_PER_SNAPSHOT_MAX).map(value => ({
                value: String(value),
                label: withDefault(String(value), value === DEFAULT_TURNS_PER_SNAPSHOT),
            })),
            onChange: value => void save({ contextTurnsPerSnapshot: Number(value) }),
        },
        {
            key: 'size',
            label: t('settingsPage.contextDefaults.size'),
            text: t('settingsPage.contextDefaults.sizeText'),
            value: settings.snapshotSize,
            options: SNAPSHOT_SIZES.map(size => ({
                value: size,
                label: withDefault(t(SIZE_LABEL_KEYS[size]), size === DEFAULT_SNAPSHOT_SIZE),
            })),
            onChange: value => void save({ contextSnapshotSize: value }),
        },
        {
            key: 'rebuild',
            label: t('settingsPage.contextDefaults.rebuild'),
            text: t('settingsPage.contextDefaults.rebuildText'),
            value: String(settings.rebuildEvery),
            options: rangeOf(REBUILD_EVERY_MIN, REBUILD_EVERY_MAX).map(count => ({
                value: String(count),
                label: withDefault(t('settingsPage.contextDefaults.rebuildValue', { count }), count === DEFAULT_REBUILD_EVERY),
            })),
            onChange: value => void save({ contextRebuildEvery: Number(value) }),
        },
    ]

    const statusText = settings.enabled ? t('settingsPage.contextDefaults.on') : t('settingsPage.contextDefaults.off')
    const knowledge = [
        { title: t('settingsPage.contextDefaults.whatTitle'), text: t('settingsPage.contextDefaults.whatText') },
        { title: t('settingsPage.contextDefaults.whenTitle'), text: t('settingsPage.contextDefaults.whenText') },
        { title: t('settingsPage.contextDefaults.runsTitle'), text: t('settingsPage.contextDefaults.runsText') },
    ]
    const layout = narrow ? 'stacked' : 'inline'

    return (
        <SettingsFrame
            page="context"
            knowledge={knowledge}
            statusText={statusText}
            status={<StatusPill kind={settings.enabled ? 'ok' : 'unset'}>{statusText}</StatusPill>}
        >
            <SettingsCard title={t('settingsPage.contextDefaults.card')}>
                <ToggleRow
                    label={t('settingsPage.contextDefaults.snapshots')}
                    description={t('settingsPage.contextDefaults.snapshotsText')}
                    checked={settings.enabled}
                    onChange={checked => void save({ contextSnapshotsEnabled: checked })}
                    disabled={'contextSnapshotsEnabled' in pending}
                    data-testid="context-snapshots-switch"
                />
                {fields.map(field => (
                    <div className={styles.field} key={field.key}>
                        <InputSelectWithHint
                            hint={field.label}
                            value={field.value}
                            onChange={field.onChange}
                            options={field.options}
                            layout={layout}
                            data-testid={`context-${field.key}`}
                        />
                        <span className={styles.fieldHint}>{field.text}</span>
                    </div>
                ))}
            </SettingsCard>
            <SettingsCard title={t('settingsPage.contextDefaults.modelCard')} data-testid="context-model-card">
                <span className={styles.fieldHint}>{t('settingsPage.contextDefaults.modelText')}</span>
                <VendorModelSelect<string>
                    vendor={draftVendor ?? chosenVendor ?? null}
                    model={draftVendor ? '' : settings.snapshotModel?.model ?? ''}
                    onChange={changeModel}
                    vendors={vendors}
                    automaticLabel={t('settingsPage.contextDefaults.automatic')}
                    pickFirstModel={false}
                />
                {keyedVendors.length === 0 && (
                    <span className={styles.fieldHint}>{t('settingsPage.contextDefaults.noKeys')}</span>
                )}
            </SettingsCard>
        </SettingsFrame>
    )
}
