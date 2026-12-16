import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { queries } from '../api/queries'
import { putVendorAllowlist } from '../services/vendorAllowlistService'
import AdminPage from '../shell/AdminPage'
import { useToast } from '../shell/ToastContext'

const KNOWLEDGE = [
    {
        title: 'What this list does',
        text: 'Checked vendors are the only ones users can see in the app — the add-vendor dropdown, API-key cards and the chat model picker.',
    },
    {
        title: 'Hiding keeps keys',
        text: 'Unchecking a vendor hides it; stored keys are kept. Leaving everything unchecked keeps all vendors visible.',
    },
]

/**
 * Which AI vendors customers can see in the react-app (Model API Keys
 * dropdown, key cards, sidebar model picker). Unchecked vendors disappear
 * for users; their stored keys are kept and come back if re-allowed.
 * Never-configured or fully-unchecked = every vendor visible, so a slip of
 * the mouse can't lock all customers out of AI.
 */
export default function VendorAllowlistPage() {
    const queryClient = useQueryClient()
    const { showToast, showError } = useToast()
    const { data, isPending } = useQuery(queries.vendorAllowlist())
    const vendors = useMemo(() => data?.vendors ?? [], [data])
    const [checked, setChecked] = useState<Set<string>>(new Set())
    const [saving, setSaving] = useState(false)
    const [filter, setFilter] = useState('')

    // A fresh read (first load, or after saving) resets the checkboxes to what is stored
    useEffect(() => {
        setChecked(new Set(vendors.filter((v) => v.allowed).map((v) => v.id)))
    }, [vendors])

    const toggle = (id: string) => {
        setChecked((prev) => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })
    }

    const setAll = (allowed: boolean) => {
        setChecked(allowed ? new Set(vendors.map((v) => v.id)) : new Set())
    }

    const handleSave = async () => {
        setSaving(true)
        try {
            await putVendorAllowlist([...checked])
            showToast(
                checked.size === 0
                    ? 'Saved. No vendors checked — every vendor stays visible to users.'
                    : `Saved. Users now see ${checked.size} of ${vendors.length} vendors.`
            )
            await queryClient.invalidateQueries({ queryKey: queries.vendorAllowlist().queryKey })
        } catch (e) {
            showError(e, 'Failed to save vendor allowlist')
        } finally {
            setSaving(false)
        }
    }

    const visible = useMemo(() => {
        const q = filter.trim().toLowerCase()
        if (!q) return vendors
        return vendors.filter(
            (v) => v.id.includes(q) || v.displayName.toLowerCase().includes(q)
        )
    }, [vendors, filter])

    return (
        <AdminPage
            title="Allowlist AI Vendors"
            subtitle={data ? `Providers · ${checked.size} of ${vendors.length} vendors` : undefined}
            knowledge={KNOWLEDGE}
            data-testid="vendor-allowlist-page"
        >
            {isPending ? (
                <p className="page-description">Loading…</p>
            ) : !data ? (
                <p className="page-description">The vendor allowlist could not be loaded.</p>
            ) : (
                <>
                    {!data.configured && (
                        <div className="banner warning">
                            Not configured yet — all {vendors.length} vendors are currently visible to users.
                        </div>
                    )}

                    <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', margin: '1rem 0', flexWrap: 'wrap' }}>
                        <input
                            type="search"
                            placeholder="Filter vendors…"
                            value={filter}
                            onChange={(e) => setFilter(e.target.value)}
                            style={{ flex: '0 1 18rem' }}
                        />
                        <button type="button" onClick={() => setAll(true)}>Check all</button>
                        <button type="button" onClick={() => setAll(false)}>Uncheck all</button>
                        <span style={{ marginLeft: 'auto', opacity: 0.7 }}>
                            {checked.size} of {vendors.length} checked
                        </span>
                        <button className="primary" onClick={() => void handleSave()} disabled={saving}>
                            {saving ? 'Saving…' : 'Save'}
                        </button>
                    </div>

                    <div className="vendor-list">
                        {visible.map((vendor) => (
                            <label
                                key={vendor.id}
                                className="vendor-card"
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.75rem',
                                    cursor: 'pointer',
                                    padding: '0.6rem 0.9rem',
                                }}
                            >
                                <input
                                    type="checkbox"
                                    checked={checked.has(vendor.id)}
                                    onChange={() => toggle(vendor.id)}
                                    data-testid={`vendor-allow-${vendor.id}`}
                                />
                                <span style={{ fontWeight: 600 }}>{vendor.displayName}</span>
                                <code style={{ opacity: 0.6 }}>{vendor.id}</code>
                                {vendor.native && <span className="status-pill priority">native</span>}
                            </label>
                        ))}
                        {visible.length === 0 && <p>No vendors match “{filter}”.</p>}
                    </div>
                </>
            )}
        </AdminPage>
    )
}
