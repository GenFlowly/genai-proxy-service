import React from 'react'
import { useTranslation } from 'react-i18next'
import { AIVendor } from '../../../constants/vendors'
import { useAuth } from '../../../context/AuthContext'
import { useTextGenerationModels } from '../../../hooks/queries/useTextGenerationModels'
import { APIKeyStatus } from '../../../models/storeCustomerVendorAPIKeys.models'
import { PillButton } from '@genflowly/component-library'
import { VendorBrandName } from '../BrandName/BrandName'
import styles from './VendorModelSelect.module.scss'

const ALL_VENDORS = Object.values(AIVendor) as AIVendor[]

export interface VendorModelSelectProps<V extends string = AIVendor> {
    vendor: V | null
    model: string
    onChange: (vendor: V | null, model: string) => void
    /** The vendors offered, in order; defaults to every first-class vendor. */
    vendors?: V[]
    /** Adds a first choice with this label that stands for no vendor (null). */
    automaticLabel?: string
    /**
     * Picking a vendor also picks its first listed model (default). Off, the
     * vendor comes with no model ('') until one is chosen from the list.
     */
    pickFirstModel?: boolean
}

export default function VendorModelSelect<V extends string = AIVendor>({
    vendor,
    model,
    onChange,
    vendors = ALL_VENDORS as unknown as V[],
    automaticLabel,
    pickFirstModel = true,
}: VendorModelSelectProps<V>) {
    const { t } = useTranslation()
    const { aiVendorAPIKeyStatusList } = useAuth()

    // Same query/localStorage seed as AIVendorWidget, for every vendor offered
    // so the picker can show models for any vendor the user may enable.
    const { data: modelsData } = useTextGenerationModels(vendors)
    const vendorModels = modelsData ?? []

    const isVendorEnabled = (v: V) =>
        aiVendorAPIKeyStatusList.find(s => s.aiVendor === v)?.status === APIKeyStatus.VALID

    const getModels = (v: V): string[] =>
        vendorModels.find(vm => vm.aiVendor === v)?.modelsList ?? []

    const handleVendorClick = (v: V) => {
        if (!isVendorEnabled(v)) return
        if (vendor === v) {
            if (!automaticLabel) onChange(null, '')
        } else {
            onChange(v, pickFirstModel ? getModels(v)[0] ?? '' : '')
        }
    }

    return (
        <div className={styles.container}>
            <div className={styles.vendorRow}>
                {automaticLabel && (
                    <div className={styles.vendorBlock}>
                        <PillButton
                            label={automaticLabel}
                            onClick={() => vendor !== null && onChange(null, '')}
                            variant={vendor === null ? 'primary' : 'secondary'}
                            data-testid="vendor-select-automatic"
                        />
                    </div>
                )}
                {vendors.map(v => {
                    const enabled = isVendorEnabled(v)
                    const active = vendor === v
                    const status = aiVendorAPIKeyStatusList.find(s => s.aiVendor === v)
                    return (
                        <div key={v} className={styles.vendorBlock}>
                            <PillButton
                                label={<VendorBrandName vendorId={v} as="span" />}
                                onClick={() => handleVendorClick(v)}
                                disabled={!enabled}
                                variant={active ? 'primary' : 'secondary'}
                                data-testid={`vendor-select-${v}`}
                            />
                            {!enabled && (
                                <span className={styles.hint}>
                                    {status?.status ?? APIKeyStatus.NOT_SET}
                                </span>
                            )}
                        </div>
                    )
                })}
            </div>

            {vendor && isVendorEnabled(vendor) && (
                <div className={styles.modelRow}>
                    {getModels(vendor).length > 0 ? (
                        <select
                            className={styles.modelSelect}
                            value={model}
                            onChange={e => onChange(vendor, e.target.value)}
                            data-testid="agent-model-select"
                        >
                            {!model && <option value="" disabled>{t('common.vendorModelSelect.chooseModel')}</option>}
                            {getModels(vendor).map(m => (
                                <option key={m} value={m}>{m}</option>
                            ))}
                        </select>
                    ) : (
                        <span className={styles.hint}>{t('common.vendorModelSelect.noModelsAvailable')}</span>
                    )}
                </div>
            )}
        </div>
    )
}
