import { getActivityDetail } from './activityDetailService'
import { fetchWithRetry } from '../utils/apiUtils'
import { endpoints } from '../config/endpoints'

jest.mock('../utils/apiUtils')

const mockFetchWithRetry = fetchWithRetry as jest.Mock

describe('getActivityDetail', () => {
    beforeEach(() => {
        jest.clearAllMocks()
    })

    test('GETs the reply\'s step texts with the bearer token', async () => {
        const steps = { 'NODE1:1': { system: 'Be brief.', prompt: 'Split it.', response: '{"claims":[]}' } }
        mockFetchWithRetry.mockResolvedValue({ ok: true, status: 200, json: async () => ({ v: 1, steps }) })

        const result = await getActivityDetail('token-1', 'CONV#1', 'MSG1')

        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.activityDetail('CONV#1', 'MSG1'), {
            method: 'GET',
            headers: { Authorization: 'Bearer token-1' },
        })
        expect(endpoints.activityDetail('CONV#1', 'MSG1')).toMatch(/\/conversation\/CONV%231\/messages\/MSG1\/activity-detail$/)
        expect(result).toEqual(steps)
    })

    test('returns null on a 404: no texts, or not the viewer\'s reply', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: false, status: 404 })
        await expect(getActivityDetail('token-1', 'C1', 'M1')).resolves.toBeNull()
    })

    test('throws on any other failure', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' })
        await expect(getActivityDetail('token-1', 'C1', 'M1')).rejects.toThrow('500')
    })
})
