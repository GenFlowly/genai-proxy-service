import { HttpMethod } from "../constants/http";
import { endpoints } from "../config/endpoints";
import { recordHostRefusal, saysOutcome } from "../stores/hostRefusalStore";
import { noteLostChange } from "../stores/engineStore";
import { serverMessageOf } from "../utils/serverMessage";

/**
 * Deliver a human/client reply to a durable run paused on an in-graph
 * interrupt(); the run resumes from its checkpoint. Returns true when the proxy
 * accepted the delivery, null when the person was told what became of it (the
 * engine stopped with it, or the account changed), else false. Plain fetch (no
 * retry) — resume is not idempotent.
 */
export async function resumeRun(
    token: string,
    runId: string,
    conversationId: string,
    payload: unknown,
): Promise<boolean | null> {
    const response = await fetch(endpoints.resumeRun(runId, conversationId), {
        method: HttpMethod.POST,
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
    });
    if (!response.ok) {
        const message = await serverMessageOf(response);
        if (!saysOutcome(message?.code)) return false;
        if (message?.code === 'ENGINE_STOPPED') noteLostChange();
        recordHostRefusal(message);
        return null;
    }
    try {
        const body = await response.json();
        return body?.resumed === true;
    } catch {
        return true;
    }
}
