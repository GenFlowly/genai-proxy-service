import { AdminCustomer } from '../../models/customers.models'
import { plural, usd } from '../../lib/format'
import { isCapped } from '../../lib/customers'
import { Meter } from '../Chips'
import table from '../AdminTable.module.css'
import styles from './customers.module.css'

/**
 * A customer's spend against the FREE caps: today's dollars over the daily cap with a meter, then
 * the month and today's requests. A PAID customer has no cap; a BYOK one runs on their own keys,
 * as every customer does while PAYGO is off.
 */
export default function FreeUsage({ customer, paygoOn, compact = false }: { customer: AdminCustomer; paygoOn: boolean; compact?: boolean }) {
    const usage = customer.usage
    if (!paygoOn || customer.accountClass === 'BYOK') return <span className={table.muted}>Own keys</span>
    if (customer.accountClass !== 'PAYGO') return <span className={table.muted}>—</span>
    if (!usage) return <span className={table.muted}>Usage unavailable</span>
    if (!isCapped(customer)) {
        return compact ? (
            <span>{usd(usage.usdToday)} today · no cap</span>
        ) : (
            <span className={table.stack}>
                <span className={table.strong}>{usd(usage.usdToday)} today</span>
                <span className={table.small}>{usd(usage.usdMonth)} this month · no cap</span>
            </span>
        )
    }
    const { caps } = usage
    const atCap = usage.limitReached != null
    if (compact) {
        return <span>{usd(usage.usdToday)} of {usd(caps.usdPerDay)} today{atCap ? ' · at the cap' : ''}</span>
    }
    return (
        <span className={`${table.stack} ${styles.usage}`}>
            <span className={table.strong}>{usd(usage.usdToday)} of {usd(caps.usdPerDay)} today</span>
            <Meter
                fraction={atCap ? 1 : caps.usdPerDay > 0 ? usage.usdToday / caps.usdPerDay : 0}
                label="Today against the daily cap"
                data-testid={`free-meter-${customer.customerId}`}
            />
            <span className={table.small}>
                {usd(usage.usdMonth)} of {usd(caps.usdPerMonth)} this month · {plural(usage.requestsToday, 'request', 'requests')}
            </span>
        </span>
    )
}
