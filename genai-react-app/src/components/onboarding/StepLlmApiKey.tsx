import React, { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { InputSelectWithHint, InputTextWithHint, SelectOption } from '@genflowly/component-library'
import { useAuth } from '../../context/AuthContext'
import { useVendorDisplayNames } from '../../hooks/useVendorDisplayNames'
import { AIVendor, storedVendorId } from '../../constants/vendors'
import { APIKeyStatus } from '../../models/storeCustomerVendorAPIKeys.models'
import { storeCustomerVendorApiKey } from '../../services/storeCustomerVendorApiKeysService'
import { keyChangeErrorText } from '../../services/keyChanges'
import { useProviderCatalog } from '../../hooks/queries/useProviderCatalog'
import { OnboardingStepShell } from './OnboardingStepShell'
import { OnboardingStepProps } from './OnboardingStep.types'
import { keyStatusText } from '../../utils/serverMessage'

const SETUP_URL_BY_CATALOG_ID: Record<string, string> = {
    openai: 'https://platform.openai.com/api-keys',
    anthropic: 'https://console.anthropic.com/settings/keys',
}
const DEFAULT_SETUP_URL = 'https://platform.openai.com/api-keys'

export function StepLlmApiKey({ onBack, onNext, isLastStep, finishing }: OnboardingStepProps): React.ReactElement {
    const { t } = useTranslation()
    const {
        getAccessTokenSilently,
        aiVendorAPIKeyStatusList,
        updateVendorApiKeyStatus,
        reloadKeys,
    } = useAuth()
    const vendorDisplayName = useVendorDisplayNames()

    const { data: catalogData } = useProviderCatalog()
    const catalog = useMemo(() => catalogData?.providers ?? [], [catalogData])
    const [vendor, setVendor] = useState('')
    const [keyInput, setKeyInput] = useState('')
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState<string | null>(null)
    const [messageKind, setMessageKind] = useState<'success' | 'error' | null>(null)

    const alreadyConfigured = aiVendorAPIKeyStatusList.some(
        s => s.status === APIKeyStatus.VALID || s.isAPIKeyValid
    )

    const vendorOptions: SelectOption[] = useMemo(() => {
        if (catalog.length > 0) {
            return catalog.map(p => ({ label: p.displayName, value: storedVendorId(p.id) }))
        }
        return (Object.values(AIVendor) as string[]).map(v => ({ label: vendorDisplayName(v), value: v }))
    }, [catalog, vendorDisplayName])

    const setupUrl = useMemo(() => {
        const provider = catalog.find(p => storedVendorId(p.id) === vendor)
        return (provider && SETUP_URL_BY_CATALOG_ID[provider.id]) || DEFAULT_SETUP_URL
    }, [catalog, vendor])

    const handleContinue = async () => {
        const key = keyInput.trim()
        if (!key) {
            onNext()
            return
        }
        if (!vendor) {
            setMessage(t('onboarding.llm.pickVendorError'))
            setMessageKind('error')
            return
        }
        setBusy(true)
        setMessage(null)
        try {
            const token = await getAccessTokenSilently()
            const response = await storeCustomerVendorApiKey(token, { aiVendor: vendor, apiKey: key })
            if (response.apiKeyStatus.updateSuccessful) {
                updateVendorApiKeyStatus(response.apiKeyStatus)
                onNext()
            } else {
                setMessage(keyStatusText(response.apiKeyStatus))
                setMessageKind('error')
            }
        } catch (err) {
            void reloadKeys()
            setMessage(keyChangeErrorText(err, vendorDisplayName(vendor), t('onboarding.genericSaveError')))
            setMessageKind('error')
        } finally {
            setBusy(false)
        }
    }

    return (
        <OnboardingStepShell
            title={t('onboarding.llm.title')}
            description={t('onboarding.llm.description')}
            linkHref={setupUrl}
            linkLabel={t('onboarding.llm.linkLabel')}
            onBack={onBack}
            onSkip={onNext}
            onContinue={() => void handleContinue()}
            continueLabel={isLastStep ? t('onboarding.finish') : t('onboarding.saveAndContinue')}
            continueDisabled={!!keyInput.trim() && !vendor}
            busy={busy || finishing}
            message={message ?? (alreadyConfigured ? t('onboarding.alreadyConfigured') : null)}
            messageKind={message === null && alreadyConfigured ? 'success' : messageKind}
        >
            <InputSelectWithHint
                hint={t('onboarding.llm.vendorHint')}
                value={vendor}
                onChange={setVendor}
                options={vendorOptions}
                data-testid="onboarding-llm-vendor-select"
            />
            <InputTextWithHint
                hint={t('onboarding.llm.keyHint')}
                type="password"
                placeholder={alreadyConfigured
                    ? t('settingsPage.aiSettings.overwriteApiKey')
                    : t('onboarding.llm.keyPlaceholder')}
                value={keyInput}
                disabled={busy}
                onChange={e => setKeyInput(e.target.value)}
                data-testid="onboarding-llm-key-input"
            />
        </OnboardingStepShell>
    )
}
