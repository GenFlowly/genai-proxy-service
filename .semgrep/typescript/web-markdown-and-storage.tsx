import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Auth0Provider } from '@auth0/auth0-react';
import { createCustomerCache } from '../utils/customerListCache';
import { customerKey, StorageSuffix } from '../utils/storageKeys';

export function PanelMarkdown({ text }: { text: string }) {
    // ruleid: react-markdown-default-components
    return <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>;
}

export function SafeMarkdown({ text }: { text: string }) {
    // ok: react-markdown-default-components
    return <ReactMarkdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS}>{text}</ReactMarkdown>;
}

// ruleid: auth0-token-in-localstorage
export const app = <Auth0Provider
    domain={domain}
    clientId={clientId}
    cacheLocation="localstorage"
    useRefreshTokens={true}
>
    <Routes />
</Auth0Provider>;

// ok: auth0-token-in-localstorage
export const saferApp = <Auth0Provider domain={domain} clientId={clientId} cacheLocation="memory" useRefreshTokens={true}>
    <Routes />
</Auth0Provider>;

// ruleid: auth0-token-in-localstorage
const client = createAuth0Client({ domain, clientId, cacheLocation: 'localstorage' });

export function persist(customerId: string, systemPrompt: string, theme: string, agentId: string) {
    // ruleid: web-phi-in-localstorage
    localStorage.setItem(customerKey(customerId, StorageSuffix.systemPrompt), systemPrompt);
    // ok: web-phi-in-localstorage
    localStorage.setItem(customerKey(customerId, StorageSuffix.selectedAgentId), agentId);
    // ok: web-phi-in-localstorage
    localStorage.setItem('theme', theme);
    // ruleid: web-phi-in-localstorage
    localStorage.setItem(`${customerId}_memories_cache_v1`, JSON.stringify([]));
    // ok: web-phi-in-localstorage
    localStorage.setItem(customerKey(customerId, StorageSuffix.lastInstruction), agentId);
    const promptKey = customerKey(customerId, StorageSuffix.systemPrompt);
    // ruleid: web-phi-in-localstorage
    localStorage.setItem(promptKey, systemPrompt);
}

export function save(memory: Cached) {
    // ok: web-phi-in-localstorage
    localStorage.setItem(customerKey(memory.customerId, suffix), JSON.stringify(memory));
}

// ruleid: web-phi-in-localstorage
export const memoriesCache = createCustomerCache<CustomerMemory[]>(StorageSuffix.memories, parse);

export const historyCaches = {
    // ruleid: web-phi-in-localstorage
    chat: createCustomerCache(`${StorageSuffix.conversationHistory}_chat`, validate),
};

// ok: web-phi-in-localstorage
export const agentsCache = createCustomerCache(StorageSuffix.customerAgents, validate);
