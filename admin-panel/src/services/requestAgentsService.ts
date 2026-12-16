import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import {
    AgentResponse,
    CreateAgentRequest,
    GetCustomerAgentsResponse,
    GetRequestAgentMapResponse,
    PutRequestAgentMapRequest,
    UpdateAgentRequest,
} from '../models/requestAgents.models'

export function getRequestAgentMap(): Promise<GetRequestAgentMapResponse> {
    return apiFetch<GetRequestAgentMapResponse>(endpoints.requestAgentMap)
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

export function updateAgent(graphId: string, payload: UpdateAgentRequest): Promise<AgentResponse> {
    return apiFetch<AgentResponse>(endpoints.agent(graphId), { method: 'PUT', body: payload })
}

export async function deleteAgent(graphId: string): Promise<void> {
    await apiFetch(endpoints.agent(graphId), { method: 'DELETE' })
}
