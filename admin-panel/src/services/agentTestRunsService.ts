import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import { SavedTestRun, SavedTestRunDetail } from '../models/agentEditor.models'

/** The admin's kept Try it runs of an agent, newest first. */
export async function listTestRuns(graphId: string): Promise<SavedTestRun[]> {
    const { runs } = await apiFetch<{ runs: SavedTestRun[] }>(endpoints.agentTestRuns(graphId))
    return runs ?? []
}

export function getTestRun(graphId: string, runId: string): Promise<SavedTestRunDetail> {
    return apiFetch<SavedTestRunDetail>(endpoints.agentTestRun(graphId, runId))
}

export async function deleteTestRun(graphId: string, runId: string): Promise<void> {
    await apiFetch(endpoints.agentTestRun(graphId, runId), { method: 'DELETE' })
}

/** Deletes all the admin's runs of an agent; how many there were. */
export async function deleteAllTestRuns(graphId: string): Promise<number> {
    const { deleted } = await apiFetch<{ deleted: number }>(endpoints.agentTestRuns(graphId), { method: 'DELETE' })
    return deleted ?? 0
}
