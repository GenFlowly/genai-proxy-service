import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import { DefaultGraphResponse, PublishDefaultGraphRequest } from '../models/defaultGraph.models'

/** The system default graph, or null when none has been published yet (404). */
export function getDefaultGraph(): Promise<DefaultGraphResponse | null> {
    return apiFetch<DefaultGraphResponse>(endpoints.defaultGraph, { notFoundAsNull: true })
}

export function publishDefaultGraph(payload: PublishDefaultGraphRequest): Promise<DefaultGraphResponse> {
    return apiFetch<DefaultGraphResponse>(endpoints.defaultGraph, { method: 'POST', body: payload })
}

/** One agent, System or the admin account's own, hydrated (request agents etc.). */
export function getAgentGraph(graphId: string): Promise<DefaultGraphResponse> {
    return apiFetch<DefaultGraphResponse>(endpoints.agent(graphId))
}
