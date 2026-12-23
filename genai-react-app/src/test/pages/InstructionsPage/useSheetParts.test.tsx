import { act, renderHook, waitFor } from '@testing-library/react'
import type { Block } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { InstructionPartResponse } from '../../../models/instruction.models'
import * as partService from '../../../services/partService'
import { savedTextOf, useSheetParts } from '../../../pages/InstructionsPage/useSheetParts'
import { part } from './instructionsPageHarness'

jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }))

const BLOCKS: Block[] = [{ type: 'part', partId: 'PRT-A', version: null }]
const BOX = { type: 'part' as const, partId: 'PRT-A', version: null }

const rendered = (version: number, text: string): InstructionPartResponse[] => [{
    partId: 'PRT-A', name: 'Rules', creatorName: 'nkrt', visibility: 'private', role: 'OWNER',
    version: null, renderedVersion: version, latestVersion: version, unavailable: false, text,
}]

beforeEach(() => {
    jest.restoreAllMocks()
    ;(useAuth as jest.Mock).mockReturnValue({ isAuthenticated: true, getAccessTokenSilently: jest.fn().mockResolvedValue('tok') })
})

describe('useSheetParts', () => {
    test('a newer reading of the latest outlives an older seed', async () => {
        jest.spyOn(partService, 'getPart').mockResolvedValue(part('PRT-A', 'Rules', { version: 3, text: 'Three rules.' }))
        const { result, rerender } = renderHook(({ seed }) => useSheetParts(seed, BLOCKS), { initialProps: { seed: rendered(2, 'Two rules.') } })
        expect(savedTextOf(result.current.known, BOX)).toBe('Two rules.')

        act(() => result.current.learn(part('PRT-A', 'Rules', { version: 3, text: 'Three rules.' })))
        rerender({ seed: rendered(2, 'Two rules.') })

        expect(savedTextOf(result.current.known, BOX)).toBe('Three rules.')
        expect(result.current.known['PRT-A'].texts).toEqual({ 2: 'Two rules.', 3: 'Three rules.' })
        expect(partService.getPart).not.toHaveBeenCalled()
    })

    test('a seed that no longer describes the part reads its latest again, once', async () => {
        const getPart = jest.spyOn(partService, 'getPart').mockResolvedValue(part('PRT-A', 'Rules', { version: 3, text: 'Three rules.' }))
        const { result, rerender } = renderHook(({ seed }) => useSheetParts(seed, BLOCKS), { initialProps: { seed: rendered(2, 'Two rules.') } })

        const listed: InstructionPartResponse[] = []
        rerender({ seed: listed })
        expect(savedTextOf(result.current.known, BOX)).toBe('Two rules.')
        await waitFor(() => expect(savedTextOf(result.current.known, BOX)).toBe('Three rules.'))
        rerender({ seed: listed })

        expect(getPart).toHaveBeenCalledTimes(1)
        expect(result.current.known['PRT-A'].reread).toBeUndefined()
    })

    test('a seed at a newer latest drops the text of the older one', () => {
        jest.spyOn(partService, 'getPart').mockReturnValue(new Promise(() => {}))
        const { result, rerender } = renderHook(({ seed }) => useSheetParts(seed, BLOCKS), { initialProps: { seed: rendered(2, 'Two rules.') } })

        rerender({ seed: [{ ...rendered(3, 'Three rules.')[0], renderedVersion: 2, text: 'Two rules.' }] })

        expect(result.current.known['PRT-A'].summary.latestVersion).toBe(3)
        expect(result.current.known['PRT-A'].latestText).toBeUndefined()
    })

    test('a part of yours that can no longer be read was deleted; someone else\'s is no longer shared', async () => {
        const gone = new Error('PART_NOT_FOUND')
        jest.spyOn(partService, 'getPart').mockRejectedValue(gone)
        const listed: InstructionPartResponse[] = []

        const mine = renderHook(({ seed }) => useSheetParts(seed, BLOCKS), { initialProps: { seed: rendered(2, 'Two rules.') } })
        mine.rerender({ seed: listed })
        await waitFor(() => expect(mine.result.current.known['PRT-A'].summary.unavailable).toBe('deleted'))

        const theirs = renderHook(({ seed }) => useSheetParts(seed, BLOCKS), {
            initialProps: { seed: [{ ...rendered(2, 'Two rules.')[0], creatorName: 'Bo', role: 'VIEW', visibility: 'shared' as const }] },
        })
        theirs.rerender({ seed: listed })
        await waitFor(() => expect(theirs.result.current.known['PRT-A'].summary.unavailable).toBe(true))
    })
})
