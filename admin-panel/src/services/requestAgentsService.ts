import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import {
    AgentResponse,
    CreateAgentRequest,
    CreateGraphAgentRequest,
    GetCustomerAgentsResponse,
    GetRequestAgentMapResponse,
    PutRequestAgentMapRequest,
    UpdateAgentRequest,
} from '../models/requestAgents.models'

/** The server still lists the action that titled notes. No app has notes, so nothing runs it. */
const NOTE_TITLE = 'NOTE_TITLE'

export async function getRequestAgentMap(): Promise<GetRequestAgentMapResponse> {
    const map = await apiFetch<GetRequestAgentMapResponse>(endpoints.requestAgentMap)
    return { ...map, entries: map.entries.filter((entry) => entry.requestType !== NOTE_TITLE) }
}

export async function putRequestAgentMapEntry(requestType: string, payload: PutRequestAgentMapRequest): Promise<void> {
    await apiFetch(endpoints.requestAgentMapEntry(requestType), { method: 'PUT', body: payload })
}

export async function deleteRequestAgentMapEntry(requestType: string): Promise<void> {
    await apiFetch(endpoints.requestAgentMapEntry(requestType), { method: 'DELETE' })
}

export function getAgents(): Promise<GetCustomerAgentsResponse> {
    return apiFetch<GetCustomerAgentsResponse>(endpoints.agents)
}

export function createAgent(payload: CreateAgentRequest): Promise<AgentResponse> {
    return apiFetch<AgentResponse>(endpoints.agents, { method: 'POST', body: payload })
}

/** A multi-step agent owned by this admin account, e.g. a copy of another agent. */
export function createGraphAgent(payload: CreateGraphAgentRequest): Promise<AgentResponse> {
    return apiFetch<AgentResponse>(endpoints.agentsGraph, { method: 'POST', body: payload })
}

export function updateAgent(graphId: string, payload: UpdateAgentRequest): Promise<AgentResponse> {
    return apiFetch<AgentResponse>(endpoints.agent(graphId), { method: 'PUT', body: payload })
}

export async function deleteAgent(graphId: string): Promise<void> {
    await apiFetch(endpoints.agent(graphId), { method: 'DELETE' })
}
