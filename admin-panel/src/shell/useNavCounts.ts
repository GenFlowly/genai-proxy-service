import { useQuery } from '@tanstack/react-query'
import { queries } from '../api/queries'
import { latestOwnedInstructions } from '../lib/instructions'
import { NavCountSource } from './navConfig'

/**
 * The numbers beside the sidebar rows. The open-report count is fetched on its own (one row of
 * the list); the others are read from whatever their page already loaded and stay blank until
 * then, so the sidebar never costs a list request of its own.
 */
export function useNavCounts(): Partial<Record<NavCountSource, number>> {
    const openReports = useQuery(queries.openReportsCount())
    const agents = useQuery({ ...queries.agents(), enabled: false })
    const instructions = useQuery({ ...queries.instructions(), enabled: false })
    const actions = useQuery({ ...queries.requestAgentMap(), enabled: false })
    const vendors = useQuery({ ...queries.vendorAllowlist(), enabled: false })

    const ownedInstructions = instructions.data ? latestOwnedInstructions(instructions.data.instructions).length : undefined

    return {
        openReports: openReports.data,
        agents: agents.data?.agents.length,
        instructions: ownedInstructions,
        defaultActions: actions.data?.entries.length,
        vendors: vendors.data?.vendors.length,
    }
}
