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

// ok: web-phi-in-localstorage
export const memoriesCache = createCustomerCache<CustomerMemory[]>(StorageSuffix.memories, parse);

export const historyCaches = {
    // ok: web-phi-in-localstorage
    chat: createCustomerCache(`${StorageSuffix.conversationHistory}_chat`, validate),
};

export function persistElsewhere(customerId: string, memories: string, theme: string) {
    // ruleid: web-phi-in-localstorage
    localStorage['memories'] = memories;
    // ruleid: web-phi-in-localstorage
    localStorage.memories = memories;
    // ruleid: web-phi-in-localstorage
    window.localStorage[customerKey(customerId, StorageSuffix.memories)] = memories;
    // ruleid: web-phi-in-localstorage
    const db = indexedDB.open('conversation-history', 1);
    // ruleid: web-phi-in-localstorage
    const cache = caches.open('memories-v1');
    // ruleid: web-phi-in-localstorage
    document.cookie = `system_prompt=${memories}`;
    // ok: web-phi-in-localstorage
    contentStorage()?.setItem(customerKey(customerId, StorageSuffix.memories), memories);
    // ok: web-phi-in-localstorage
    sessionStorage.setItem('memories', memories);
    // ok: web-phi-in-localstorage
    localStorage['theme'] = theme;
    // ok: web-phi-in-localstorage
    localStorage.theme = theme;
    // ok: web-phi-in-localstorage
    const assets = caches.open('static-v3');
    return [db, cache, assets];
}

// ok: web-phi-in-localstorage
export const agentsCache = createCustomerCache(StorageSuffix.customerAgents, validate);
