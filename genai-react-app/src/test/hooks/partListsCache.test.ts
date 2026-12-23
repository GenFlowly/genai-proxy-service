import { QueryClient } from '@tanstack/react-query'
import { PARTS_QUERY_KEY } from '../../hooks/queries/queryKeys'
import { cachedPart, dropPartFromLists, showPartInLists } from '../../hooks/queries/useParts'
import { PartListResponse, PartResponse } from '../../models/part.models'

const part = (id: string, extra: Partial<PartResponse> = {}): PartResponse => ({
    id, version: 1, name: id, text: `${id} text.`, role: 'OWNER', creatorId: 'C1', visibility: 'private', ...extra,
})

const key = (scope: string) => [PARTS_QUERY_KEY, 'C1', scope, 3]
const ids = (client: QueryClient, scope: string) => client.getQueryData<PartListResponse>(key(scope))!.parts.map(item => item.id)

function lists(): QueryClient {
    const client = new QueryClient()
    client.setQueryData<PartListResponse>(key('mine'), { parts: [part('PRT-A'), part('PRT-B')], nextCursor: null })
    client.setQueryData<PartListResponse>(key('shared'), { parts: [part('PRT-S', { role: 'VIEW', creatorId: 'C2', visibility: 'shared' })], nextCursor: null })
    client.setQueryData<PartListResponse>(key('library'), { parts: [part('PRT-L', { role: 'VIEW', creatorId: 'C3', visibility: 'public' })], nextCursor: null })
    return client
}

describe('the cached parts lists', () => {
    test('a part made here goes first in Mine, and nowhere else', () => {
        const client = lists()
        showPartInLists(client, part('PRT-NEW'))
        expect(ids(client, 'mine')).toEqual(['PRT-NEW', 'PRT-A', 'PRT-B'])
        expect(ids(client, 'shared')).toEqual(['PRT-S'])
        expect(ids(client, 'library')).toEqual(['PRT-L'])
    })

    test('a commit replaces the part where it is listed', () => {
        const client = lists()
        showPartInLists(client, part('PRT-B', { version: 2, name: 'Renamed' }))
        expect(ids(client, 'mine')).toEqual(['PRT-A', 'PRT-B'])
        expect(cachedPart(client, 'PRT-B')).toMatchObject({ version: 2, name: 'Renamed' })
        showPartInLists(client, part('PRT-S', { role: 'EDIT', creatorId: 'C2', visibility: 'shared', version: 4 }))
        expect(cachedPart(client, 'PRT-S')).toMatchObject({ version: 4 })
        expect(ids(client, 'mine')).toEqual(['PRT-A', 'PRT-B'])
    })

    test('publishing adds the part to the Library; unpublishing takes it out', () => {
        const client = lists()
        showPartInLists(client, part('PRT-A', { visibility: 'public' }))
        expect(ids(client, 'library')).toEqual(['PRT-A', 'PRT-L'])
        expect(cachedPart(client, 'PRT-A')).toMatchObject({ visibility: 'public' })
        showPartInLists(client, part('PRT-A', { visibility: 'private' }))
        expect(ids(client, 'library')).toEqual(['PRT-L'])
        expect(ids(client, 'mine')).toEqual(['PRT-A', 'PRT-B'])
    })

    test('a deleted part leaves every list', () => {
        const client = lists()
        showPartInLists(client, part('PRT-A', { visibility: 'public' }))
        dropPartFromLists(client, 'PRT-A')
        expect(ids(client, 'mine')).toEqual(['PRT-B'])
        expect(ids(client, 'library')).toEqual(['PRT-L'])
        expect(cachedPart(client, 'PRT-A')).toBeUndefined()
    })
})
