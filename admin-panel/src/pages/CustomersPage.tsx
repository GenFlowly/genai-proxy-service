import { FormEvent, KeyboardEvent, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { MenuSearchField, PillButton, SettingsCard } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { AdminCustomer } from '../models/customers.models'
import { customerName, customerPath, customersKnowledge, isPaygoOn, PAYGO_OFF_TEXT } from '../lib/customers'
import { errorToastText } from '../shell/ToastContext'
import { ClassChip, TierChip } from '../components/Chips'
import CustomerDock from '../components/customers/CustomerDock'
import FreeUsage from '../components/customers/FreeUsage'
import PaygoTiersCard from '../components/customers/PaygoTiersCard'
import AdminPage from '../shell/AdminPage'
import { useShell } from '../shell/ShellContext'
import table from '../components/AdminTable.module.css'
import styles from '../components/customers/customers.module.css'

/** The proxy reads at most this much of a query (an email's longest length). */
const MAX_QUERY_LENGTH = 254

const MATCHED_BY: Record<AdminCustomer['matchedBy'], string> = {
    email: 'email',
    username: 'username',
    customerId: 'customer id',
}

/**
 * Admin › Customers: the PAYGO tiers card with the FREE caps, a lookup by exact email, username or
 * customer id, the customers it finds with their class, tier and FREE usage, and the selected one
 * in the dock with their details, usage and the class and tier change. While PAYGO is off one
 * line says so in place of the tiers card, and nothing PAYGO can be changed.
 */
export default function CustomersPage() {
    const queryClient = useQueryClient()
    const navigate = useNavigate()
    const { isPhone } = useShell()
    const limits = useQuery(queries.paygoLimits())
    const paygoOn = isPaygoOn(limits.data)
    const lastSearch = useQuery(queries.lastCustomerSearch())
    const submitted = lastSearch.data ?? ''
    const [typed, setTyped] = useState<string | null>(null)
    const [selectedId, setSelectedId] = useState<string | null>(null)
    const searchForm = useRef<HTMLFormElement>(null)
    const results = useQuery({ ...queries.customerLookup(submitted), enabled: submitted !== '' })

    const text = typed ?? submitted
    const customers = results.data?.customers ?? []
    const selected = customers.find((customer) => customer.customerId === selectedId) ?? customers[0] ?? null

    const search = (event: FormEvent) => {
        event.preventDefault()
        const query = text.trim().slice(0, MAX_QUERY_LENGTH)
        if (!query) return
        queryClient.setQueryData(queries.lastCustomerSearch().queryKey, query)
        setSelectedId(null)
        if (query === submitted) void results.refetch()
    }

    // The library's search field blurs itself on Enter, which cancels the form's implicit submit.
    const onSearchKey = (event: KeyboardEvent) => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing || !(event.target instanceof HTMLInputElement)) return
        event.preventDefault()
        searchForm.current?.requestSubmit()
    }

    const onRowKey = (event: KeyboardEvent, customer: AdminCustomer) => {
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        setSelectedId(customer.customerId)
    }

    const searchRow = (
        <form ref={searchForm} className={`${styles.searchRow} ${isPhone ? styles.searchPhone : ''}`} onSubmit={search} role="search" data-testid="customer-search-form">
            <div className={styles.searchField} onKeyDownCapture={onSearchKey}>
                <MenuSearchField
                    value={text}
                    onChange={setTyped}
                    placeholder="Search by email, username or customer id"
                    clearLabel="Clear search"
                    variant={isPhone ? 'menu' : 'sidebar'}
                    data-testid="customer-search"
                />
            </div>
            <PillButton label="Search" size={isPhone ? 'lg' : 'sm'} type="submit" disabled={text.trim() === ''} data-testid="customer-search-submit" />
            {results.data && !isPhone && (
                <span className={styles.resultCount} data-testid="customer-result-count">
                    {customers.length === 1 ? '1 customer' : `${customers.length} customers`}
                </span>
            )}
        </form>
    )

    const desktopTable = (
        <div className={table.scroll}>
            <table className={`${table.table} ${table.selectable}`}>
                <thead>
                    <tr>
                        <th scope="col">Customer</th>
                        <th scope="col">Class</th>
                        <th scope="col">Tier</th>
                        <th scope="col">Usage</th>
                        <th scope="col">Found by</th>
                        <th scope="col"><span className={styles.visuallyHidden}>Actions</span></th>
                    </tr>
                </thead>
                <tbody>
                    {customers.map((customer) => {
                        const isSelected = customer.customerId === selected?.customerId
                        return (
                            <tr
                                key={customer.customerId}
                                className={isSelected ? table.selected : undefined}
                                aria-selected={isSelected}
                                tabIndex={0}
                                onClick={() => setSelectedId(customer.customerId)}
                                onKeyDown={(event) => onRowKey(event, customer)}
                                data-testid={`customer-row-${customer.customerId}`}
                            >
                                <td>
                                    <span className={table.stack}>
                                        <span className={table.strong}>{customerName(customer)}</span>
                                        <span className={`${table.mono} ${table.muted}`}>{customer.customerId}</span>
                                    </span>
                                </td>
                                <td><ClassChip accountClass={customer.accountClass} /></td>
                                <td>{customer.accountClass === 'PAYGO' ? <TierChip tier={customer.tier ?? 'FREE'} /> : <span className={table.muted}>—</span>}</td>
                                <td><FreeUsage customer={customer} paygoOn={paygoOn} /></td>
                                <td className={table.muted}>{MATCHED_BY[customer.matchedBy] ?? customer.matchedBy}</td>
                                <td>
                                    <span className={table.acts}>
                                        <PillButton
                                            label="Usage"
                                            variant="secondary"
                                            size="sm"
                                            onClick={(event) => {
                                                event.stopPropagation()
                                                navigate(customerPath(customer.customerId))
                                            }}
                                            data-testid={`customer-open-${customer.customerId}`}
                                        />
                                    </span>
                                </td>
                            </tr>
                        )
                    })}
                </tbody>
            </table>
        </div>
    )

    const phoneRows = (
        <div className={table.phoneRows}>
            {customers.map((customer) => (
                <button
                    key={customer.customerId}
                    type="button"
                    className={`${table.phoneRow} ${table.button}`}
                    aria-pressed={customer.customerId === selected?.customerId}
                    onClick={() => setSelectedId(customer.customerId)}
                    data-testid={`customer-row-${customer.customerId}`}
                >
                    <span className={table.phoneTop}>
                        <span className={table.phoneTitle}>{customerName(customer)}</span>
                        <ClassChip accountClass={customer.accountClass} />
                        {customer.accountClass === 'PAYGO' && <TierChip tier={customer.tier ?? 'FREE'} />}
                    </span>
                    <span className={table.phoneMeta}>
                        <span className={table.mono}>{customer.customerId}</span>
                        <span>·</span>
                        <FreeUsage customer={customer} paygoOn={paygoOn} compact />
                    </span>
                </button>
            ))}
        </div>
    )

    let list
    if (submitted === '') {
        list = <p className={styles.searchState}>Find a customer by their exact email, username or customer id.</p>
    } else if (results.isPending) {
        list = <p className={styles.searchState} role="status">Searching…</p>
    } else if (!results.data) {
        list = <p className={styles.searchState} data-testid="customer-search-error">The search failed: {errorToastText(results.error)}</p>
    } else if (customers.length === 0) {
        list = <p className={styles.searchState} data-testid="customer-search-empty">No customer has the email, username or id “{submitted}”.</p>
    } else {
        list = isPhone ? phoneRows : desktopTable
    }

    return (
        <AdminPage
            title="Customers"
            subtitle={results.data ? `${customers.length} found` : 'Admin'}
            width="wide"
            knowledge={customersKnowledge(limits.data?.free, paygoOn)}
            legacy={false}
            dock={!isPhone && selected ? <CustomerDock customer={selected} onOpen={() => navigate(customerPath(selected.customerId))} /> : undefined}
            data-testid="customers-page"
        >
            {limits.data && !paygoOn ? (
                <p className={styles.searchState} data-testid="paygo-off">{PAYGO_OFF_TEXT}</p>
            ) : (
                <PaygoTiersCard />
            )}
            <SettingsCard aria-label="Customers" flush data-testid="customer-results">
                {searchRow}
                {list}
            </SettingsCard>
            {isPhone && selected && (
                <div className={styles.phoneDock} data-testid="customer-phone-dock">
                    <CustomerDock customer={selected} onOpen={() => navigate(customerPath(selected.customerId))} />
                </div>
            )}
        </AdminPage>
    )
}
