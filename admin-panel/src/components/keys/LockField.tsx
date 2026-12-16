import { useQuery } from '@tanstack/react-query'
import { InputSelectWithHint, InputTextWithHint } from '@genflowly/component-library'
import { queries } from '../../api/queries'
import { SystemKeyKind } from '../../models/systemApiKeys.models'

/**
 * The models a lock may name for [vendor]: for an LLM key the provider catalog's chat models (the
 * list the proxy checks a lock against), else, for a vendor the catalog doesn't show, the models
 * listed through its active key. Null means there is no list to pick from and the field takes
 * the model's id as typed; the proxy still checks it.
 */
export function useLockModels(kind: SystemKeyKind, vendor: string, enabled: boolean): { models: string[] | null; loading: boolean } {
    const llm = kind === 'LLM' && vendor !== ''
    const catalog = useQuery({ ...queries.providerCatalog(), enabled: enabled && llm })
    const listed = catalog.data?.providers.find((provider) => provider.id === vendor)?.models.map((model) => model.name)
    const fallback = useQuery({ ...queries.systemVendorModels(vendor), enabled: enabled && llm && catalog.isFetched && !listed })
    if (!llm) return { models: null, loading: false }
    if (listed) return { models: listed, loading: false }
    if (catalog.isPending || fallback.isPending) return { models: null, loading: enabled }
    return { models: fallback.data && fallback.data.length > 0 ? fallback.data : null, loading: false }
}

interface LockFieldProps {
    kind: SystemKeyKind
    vendor: string
    value: string
    onChange: (model: string) => void
    disabled?: boolean
    stacked?: boolean
    'data-testid'?: string
}

/** The picker's "Any model" choice; the select keeps "" for its own placeholder. */
const ANY_MODEL = '__any_model__'

/** "Lock to model": a picker of the vendor's models with "Any model" first, or a typed model id. */
export default function LockField({ kind, vendor, value, onChange, disabled, stacked, 'data-testid': testId }: LockFieldProps) {
    const { models, loading } = useLockModels(kind, vendor, !disabled)
    const layout = stacked ? 'stacked' : 'inline'
    if (models) {
        const options = [{ label: 'Any model', value: ANY_MODEL }, ...models.map((model) => ({ label: model, value: model }))]
        if (value && !models.includes(value)) options.push({ label: value, value })
        return (
            <InputSelectWithHint
                hint="Lock to model"
                value={value || ANY_MODEL}
                onChange={(picked) => onChange(picked === ANY_MODEL ? '' : picked)}
                options={options}
                layout={layout}
                data-testid={testId}
            />
        )
    }
    return (
        <InputTextWithHint
            hint="Lock to model"
            placeholder={loading ? 'Loading models…' : 'Any model, or type a model id'}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            disabled={disabled}
            layout={layout}
            data-testid={testId}
        />
    )
}
