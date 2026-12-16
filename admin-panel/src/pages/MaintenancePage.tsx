import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { PillButton, SettingsCard, SettingsRow, StatusPill } from '@genflowly/component-library'
import type { KnowledgeItem } from '@genflowly/component-library'
import { CatalogRefreshResult, queries } from '../api/queries'
import { ICONS } from '../constants/icons'
import { timeOfDay } from '../lib/format'
import { useVendorDisplayNames } from '../lib/vendorNames'
import { refreshModelCatalog } from '../services/maintenanceService'
import AdminPage from '../shell/AdminPage'
import { useShell } from '../shell/ShellContext'
import { errorToastText, useToast } from '../shell/ToastContext'

const KNOWLEDGE: KnowledgeItem[] = [
    {
        title: 'Model catalog',
        text: 'The list of models and prices every page reads. It rebuilds daily on its own; refresh it after adding a system key or when a vendor ships a model.',
    },
]

/** Vendors named in the result line before the rest fold into "and N more". */
const SHOWN_VENDORS = 6

/** Operations an admin runs by hand. Today: rebuilding the model catalog. */
export default function MaintenancePage() {
    const queryClient = useQueryClient()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const vendorName = useVendorDisplayNames()
    const { data: last } = useQuery(queries.modelCatalogRefresh())
    const [running, setRunning] = useState(false)

    const remember = (result: CatalogRefreshResult) =>
        queryClient.setQueryData(queries.modelCatalogRefresh().queryKey, result)

    const refresh = async () => {
        setRunning(true)
        try {
            const { modelsStored } = await refreshModelCatalog()
            const counts = Object.fromEntries(Object.entries(modelsStored).map(([vendor, count]) => [vendor, Number(count) || 0]))
            remember({ at: new Date().toISOString(), counts })
            showToast('Model catalog refreshed')
        } catch (e) {
            remember({ at: new Date().toISOString(), error: errorToastText(e) })
            showError(e, 'The model catalog refresh failed')
        } finally {
            setRunning(false)
        }
    }

    const summary = (result: CatalogRefreshResult): string => {
        if (result.error) return result.error
        const vendors = Object.entries(result.counts ?? {}).sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
        if (vendors.length === 0) return 'No vendor answered; the catalog kept its rows.'
        const total = vendors.reduce((sum, [, count]) => sum + count, 0)
        const named = vendors.slice(0, SHOWN_VENDORS).map(([vendor, count]) => `${vendorName(vendor)} ${count}`)
        const more = vendors.length > SHOWN_VENDORS ? ` and ${vendors.length - SHOWN_VENDORS} more` : ''
        return `${total} models from ${vendors.length} vendors · ${named.join(' · ')}${more}`
    }

    const pill = last
        ? last.error
            ? <StatusPill kind="warn">Refresh failed</StatusPill>
            : <StatusPill kind="ok">Refreshed at {timeOfDay(last.at)}</StatusPill>
        : undefined

    return (
        <AdminPage
            title="Maintenance"
            subtitle="Model catalog"
            status={<StatusPill kind="locked">1 operation</StatusPill>}
            knowledge={KNOWLEDGE}
            legacy={false}
            data-testid="maintenance-page"
        >
            <SettingsCard
                title="Model catalog"
                icon={ICONS.REFRESH}
                pills={pill}
                hint={isPhone ? undefined : 'Also runs daily'}
                data-testid="maintenance-catalog"
            >
                <SettingsRow
                    label="Rebuild from every vendor with a system key"
                    description={isPhone ? 'Also runs daily.' : 'Takes about a minute. Pages keep working while it runs.'}
                    action={(
                        <PillButton
                            label={running ? 'Refreshing…' : 'Refresh now'}
                            icon={ICONS.REFRESH}
                            iconSize={12}
                            size={isPhone ? 'md' : 'sm'}
                            disabled={running}
                            onClick={() => void refresh()}
                            data-testid="maintenance-refresh"
                        />
                    )}
                />
                <SettingsRow
                    label="Last result"
                    description={last ? summary(last) : 'No refresh from this panel yet in this session.'}
                    data-testid="maintenance-last-result"
                />
            </SettingsCard>
        </AdminPage>
    )
}
