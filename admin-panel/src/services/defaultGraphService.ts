import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import {
    DefaultGraphResponse,
    PublishDefaultGraphRequest,
    UpdateDefaultGraphRequest,
} from '../models/defaultGraph.models'

/** The system default graph, or null when none has been published yet (404). */
export function getDefaultGraph(): Promise<DefaultGraphResponse | null> {
    return apiFetch<DefaultGraphResponse>(endpoints.defaultGraph, { notFoundAsNull: true })
}

export function publishDefaultGraph(payload: PublishDefaultGraphRequest): Promise<DefaultGraphResponse> {
    return apiFetch<DefaultGraphResponse>(endpoints.defaultGraph, { method: 'POST', body: payload })
}

export function updateDefaultGraph(payload: UpdateDefaultGraphRequest): Promise<DefaultGraphResponse> {
    return apiFetch<DefaultGraphResponse>(endpoints.defaultGraph, { method: 'PUT', body: payload })
}

/** A single admin-owned agent graph, hydrated (request agents etc.). */
export function getAgentGraph(graphId: string): Promise<DefaultGraphResponse> {
    return apiFetch<DefaultGraphResponse>(endpoints.agent(graphId))
}

/** Same update semantics as the default graph, addressed by graphId. */
export function updateAgentGraph(graphId: string, payload: UpdateDefaultGraphRequest): Promise<DefaultGraphResponse> {
    return apiFetch<DefaultGraphResponse>(endpoints.agent(graphId), { method: 'PUT', body: payload })
}
