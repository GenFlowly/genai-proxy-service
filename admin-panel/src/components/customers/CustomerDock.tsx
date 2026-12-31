import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { formatCompactCount, InputSelectWithHint, PillButton, SettingsCard, StatusPill } from '@genflowly/component-library'
import { queries } from '../../api/queries'
import { ICONS } from '../../constants/icons'
import { AccountClass, AccountTier, AdminCustomer, PatchAdminCustomerRequest } from '../../models/customers.models'
import { patchCustomer } from '../../services/customersService'
import { CAP_NAMES, changeConfirmation, classLabel, customerName, isCapped, isPaygoOn } from '../../lib/customers'
import { dateTime, longDate, plural, usd, utcToday } from '../../lib/format'
import { useConfirm } from '../../shell/ConfirmContext'
import { useToast } from '../../shell/ToastContext'
import CustomerIndexCard from './CustomerIndexCard'
import styles from './customers.module.css'

const CLIENT_NAMES: Record<string, string> = { REACT_APP: 'Web and iOS app', ADMIN_PANEL: 'Admin panel' }

/** The first day of [today]'s UTC month. */
const monthStart = (today: string) => `${today.slice(0, 8)}01`

interface CustomerDockProps {
    customer: AdminCustomer
}

/** Who the customer is: email, id, username, sign-up, class, tier, the apps they use. */
export function CustomerDetailsCard({ customer }: CustomerDockProps) {
    return (
        <SettingsCard title={customer.username ? `@${customer.username}` : customerName(customer)} icon={ICONS.USER_CIRCLE} data-testid="customer-details">
            <dl className={styles.kv}>
                {customer.email && (<><dt>Email</dt><dd>{customer.email}</dd></>)}
                <dt>Customer id</dt><dd className={styles.mono}>{customer.customerId}</dd>
                {customer.createdAt && (<><dt>Signed up</dt><dd>{longDate(customer.createdAt)}</dd></>)}
                <dt>Class</dt><dd>{customer.accountClass ?? 'Not set yet'}</dd>
                {customer.accountClass === 'PAYGO' && (<><dt>Tier</dt><dd>{customer.tier ?? 'FREE'}</dd></>)}
                <dt>Apps</dt><dd>{customer.clients.map((client) => CLIENT_NAMES[client] ?? client).join(', ') || '—'}</dd>
            </dl>
        </SettingsCard>
    )
}

/**
 * Where the customer stands against the FREE caps today and this month, and what they spent this
 * UTC month by kind (one usage read for the month so far). No cap applies while PAYGO is off.
 */
export function CustomerUsageCard({ customer }: CustomerDockProps) {
    const today = utcToday()
    const month = useQuery(queries.customerUsage(customer.customerId, monthStart(today), today))
    const paygoOn = isPaygoOn(useQuery(queries.paygoLimits()).data)
    const usage = customer.usage
    const capped = paygoOn && isCapped(customer)
    const reached = capped && usage?.limitReached
    const totals = month.data?.totals

    return (
        <SettingsCard
            title="Usage"
            icon={ICONS.TOKENS}
            pills={reached ? <StatusPill kind="warn">At the cap</StatusPill> : capped ? <StatusPill>Under the cap</StatusPill> : undefined}
            data-testid="customer-usage-card"
        >
            <dl className={styles.kv}>
                {usage && paygoOn && customer.accountClass === 'PAYGO' && (
                    <>
                        <dt>Today</dt>
                        <dd data-testid="customer-usage-today">
                            {capped
                                ? `${usd(usage.usdToday)} of ${usd(usage.caps.usdPerDay)} · ${usage.requestsToday.toLocaleString('en-US')} of ${plural(usage.caps.requestsPerDay, 'request', 'requests')}`
                                : `${usd(usage.usdToday)} · ${plural(usage.requestsToday, 'request', 'requests')}`}
                        </dd>
                        <dt>This month</dt>
                        <dd>{capped ? `${usd(usage.usdMonth)} of ${usd(usage.caps.usdPerMonth)}` : usd(usage.usdMonth)}</dd>
                        {reached && (
                            <>
                                <dt>Stopped by</dt>
                                <dd data-testid="customer-usage-reached">the {CAP_NAMES[reached]} until {dateTime(usage.resetsAt)}</dd>
                            </>
                        )}
                        {capped && !reached && (<><dt>Resets</dt><dd>{dateTime(usage.dayResetsAt)}</dd></>)}
                    </>
                )}
                <dt>By kind</dt>
                <dd data-testid="customer-usage-by-kind">
                    {month.isPending ? 'Loading…' : !totals ? 'Could not be loaded' : (
                        <>
                            <span className={styles.line}>LLM {usd(totals.llmCostUsd)} · embeddings {usd(totals.embeddingCostUsd)}</span>
                            <span className={styles.line}>web search {usd(totals.webSearchCostUsd)} (estimate) · vector DB {formatCompactCount(totals.vectorDbOperations)} calls</span>
                            <span className={styles.lineMuted}>this UTC month</span>
                        </>
                    )}
                </dd>
            </dl>
        </SettingsCard>
    )
}

/**
 * Class and tier pickers (tier only for PAYGO), saved through the typed confirm. Moving a customer
 * to BYOK says first that their own keys are now required. [customer] is the row as read; the
 * card is keyed by customer so its pickers start from what is stored.
 */
export function CustomerChangeCard({ customer }: CustomerDockProps) {
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { showToast, showError } = useToast()
    const limits = useQuery(queries.paygoLimits())
    const storedTier: AccountTier = customer.tier ?? 'FREE'
    const [accountClass, setAccountClass] = useState<AccountClass | ''>(customer.accountClass ?? '')
    const [tier, setTier] = useState<AccountTier>(storedTier)
    const [saving, setSaving] = useState(false)

    const classChanged = accountClass !== '' && accountClass !== customer.accountClass
    const tierChanged = accountClass === 'PAYGO' && tier !== storedTier
    const changed = classChanged || tierChanged
    const toByok = accountClass === 'BYOK' && customer.accountClass !== 'BYOK'

    const save = async () => {
        if (!changed) return
        if (!(await confirm(changeConfirmation(customer, accountClass, tier, limits.data?.free)))) return
        const change: PatchAdminCustomerRequest = classChanged ? { accountClass } : {}
        if (accountClass === 'PAYGO') change.tier = tier
        setSaving(true)
        try {
            const result = await patchCustomer(customer.customerId, change)
            showToast(`${customerName(customer)} is now ${classLabel(result.accountClass, result.tier)}`)
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['customers'] }),
                queryClient.invalidateQueries({ queryKey: ['customer-usage', customer.customerId] }),
            ])
        } catch (error) {
            showError(error, `Could not change ${customerName(customer)}`)
        } finally {
            setSaving(false)
        }
    }

    return (
        <SettingsCard title="Change class or tier" icon={ICONS.STEPS} data-testid="customer-change">
            <div className={styles.changeFields}>
                <InputSelectWithHint
                    hint="Class"
                    value={accountClass}
                    onChange={(value) => setAccountClass(value as AccountClass)}
                    options={[{ label: 'PAYGO', value: 'PAYGO' }, { label: 'BYOK', value: 'BYOK' }]}
                    placeholder="Not set yet"
                    data-testid="customer-class"
                />
                {accountClass === 'PAYGO' && (
                    <InputSelectWithHint
                        hint="Tier"
                        value={tier}
                        onChange={(value) => setTier(value as AccountTier)}
                        options={[{ label: 'FREE', value: 'FREE' }, { label: 'PAID', value: 'PAID' }]}
                        data-testid="customer-tier"
                    />
                )}
                {toByok && (
                    <p className={styles.note} data-testid="byok-note">
                        Their own keys are required from their next request: BYOK customers never use the platform’s keys.
                    </p>
                )}
                <PillButton
                    label={saving ? 'Saving…' : 'Save'}
                    size="sm"
                    className={styles.block}
                    disabled={!changed || saving}
                    onClick={() => void save()}
                    data-testid="customer-change-save"
                />
            </div>
        </SettingsCard>
    )
}

interface CustomerDockActions {
    /** Opens the customer's usage page; the Customers list offers it. */
    onOpen?: () => void
    /** Exports the usage page's window as CSV; the usage page offers it. */
    onExport?: () => void
    exporting?: boolean
}

/**
 * The selected customer's cards: details, usage, the search index, the class and tier change (only while PAYGO is
 * on), and the page's actions.
 */
export default function CustomerDock({ customer, onOpen, onExport, exporting = false }: CustomerDockProps & CustomerDockActions) {
    const paygoOn = isPaygoOn(useQuery(queries.paygoLimits()).data)
    return (
        <>
            <CustomerDetailsCard customer={customer} />
            <CustomerUsageCard customer={customer} />
            <CustomerIndexCard customer={customer} />
            {paygoOn && <CustomerChangeCard key={`${customer.customerId}:${customer.accountClass}:${customer.tier}`} customer={customer} />}
            {(onOpen || onExport) && (
                <SettingsCard title="Usage details" icon={ICONS.TOKENS} data-testid="customer-actions">
                    <div className={styles.changeFields}>
                        {onOpen && (
                            <PillButton label="Open usage" size="sm" className={styles.block} onClick={onOpen} data-testid="customer-open-usage" />
                        )}
                        {onExport && (
                            <PillButton
                                label={exporting ? 'Exporting…' : 'Export CSV'}
                                icon={ICONS.SAVE}
                                iconSize={12}
                                variant="secondary"
                                size="sm"
                                className={styles.block}
                                disabled={exporting}
                                onClick={onExport}
                                data-testid="customer-export"
                            />
                        )}
                    </div>
                </SettingsCard>
            )}
        </>
    )
}
