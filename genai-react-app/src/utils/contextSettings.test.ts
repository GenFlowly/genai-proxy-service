import { contextSettingsOf, rangeOf, snapshotModelOf } from './contextSettings'

describe('contextSettingsOf', () => {
    test('a setting never changed is at its default', () => {
        const defaults = {
            enabled: true,
            summarizeAtPercent: 70,
            turnsPerSnapshot: 6,
            snapshotSize: 'medium',
            rebuildEvery: 5,
            snapshotModel: null,
        }
        expect(contextSettingsOf(null)).toEqual(defaults)
        expect(contextSettingsOf({})).toEqual(defaults)
        expect(contextSettingsOf({
            contextSnapshotsEnabled: null,
            contextSummarizeAtPercent: null,
            contextTurnsPerSnapshot: null,
            contextSnapshotSize: null,
            contextRebuildEvery: null,
            contextSnapshotModel: null,
        })).toEqual(defaults)
    })

    test('reads the stored values', () => {
        expect(contextSettingsOf({
            contextSnapshotsEnabled: false,
            contextSummarizeAtPercent: 50,
            contextTurnsPerSnapshot: 3,
            contextSnapshotSize: 'large',
            contextRebuildEvery: 20,
            contextSnapshotModel: { aiVendor: 'xai', model: 'grok-4.3' },
        })).toEqual({
            enabled: false,
            summarizeAtPercent: 50,
            turnsPerSnapshot: 3,
            snapshotSize: 'large',
            rebuildEvery: 20,
            snapshotModel: { aiVendor: 'xai', model: 'grok-4.3' },
        })
    })

    test('a value the server would refuse reads as the default, as on the server', () => {
        const settings = contextSettingsOf({
            contextSummarizeAtPercent: 60,
            contextTurnsPerSnapshot: 2,
            contextSnapshotSize: 'huge',
            contextRebuildEvery: 21,
        })
        expect(settings.summarizeAtPercent).toBe(70)
        expect(settings.turnsPerSnapshot).toBe(6)
        expect(settings.snapshotSize).toBe('medium')
        expect(settings.rebuildEvery).toBe(5)
    })

    test('a blank model is automatic', () => {
        expect(snapshotModelOf({ aiVendor: '', model: '' })).toBeNull()
        expect(snapshotModelOf({ aiVendor: 'OPENAI', model: ' ' })).toBeNull()
        expect(snapshotModelOf(undefined)).toBeNull()
    })
})

test('rangeOf includes both ends', () => {
    expect(rangeOf(3, 6)).toEqual([3, 4, 5, 6])
})
