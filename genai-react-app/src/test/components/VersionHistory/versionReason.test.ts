import i18n from '../../../i18n'
import { versionReasonText } from '../../../components/VersionHistory/versionReason'
import { VersionSummary } from '../../../services/versioningService'

const t = i18n.t.bind(i18n)
const summary = (reason: string, extra: Partial<VersionSummary> = {}): VersionSummary => ({
    version: 5, reason, createdAt: '2026-12-01T12:00:00Z', authorId: 'C1', ...extra,
})
const partName = (id: string) => (id === 'PRT-1' ? 'Citations' : undefined)

test('a re-render names the part and its new version, and whose commit it was when not the reader\'s', () => {
    const updated = summary('PART_UPDATED', { details: { partId: 'PRT-1', from: '4', to: '5' } })
    expect(versionReasonText(updated, 'instructions', t, { partName, selfId: 'C1' })).toBe('Citations v5 · automatic')
    expect(versionReasonText({ ...updated, authorId: 'C2', authorName: 'maria' }, 'instructions', t, { partName, selfId: 'C1' }))
        .toBe('Citations v5 by maria · automatic')
    expect(versionReasonText({ ...updated, details: { partId: 'PRT-X', to: '2' } }, 'instructions', t)).toBe('A part v2 · automatic')
    expect(versionReasonText(summary('PART_REMOVED', { details: { partId: 'PRT-1' } }), 'instructions', t, { partName }))
        .toBe('Citations became text · automatic')
})

test('the other reasons read as before', () => {
    expect(versionReasonText(summary('CREATED'), 'instructions', t)).toBe('Created')
    expect(versionReasonText(summary('RESTORED', { details: { restoredFrom: '2' } }), 'agents', t)).toBe('Restored v2')
    expect(versionReasonText(summary('COMMITTED'), 'instructions', t)).toBe('Committed')
})
