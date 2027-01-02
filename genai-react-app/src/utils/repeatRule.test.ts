import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { isRead, outcomeOf, SAFE_CHANGES } from './repeatRule'

describe('outcomeOf', () => {
    test.each<[number | null, string | undefined, ReturnType<typeof outcomeOf>]>([
        [null, undefined, 'unknown'],
        [500, undefined, 'unknown'],
        [500, 'MEMORY_ADD_FAILED', 'unknown'],
        [502, undefined, 'unknown'],
        [503, undefined, 'unknown'],
        [504, undefined, 'unknown'],
        [503, 'SERVER_BUSY', 'nothing-done'],
        [429, 'RATE_LIMITED', 'nothing-done'],
        [429, undefined, 'said'],
        [428, 'AI_DATA_CONSENT_REQUIRED', 'said'],
        [503, 'KEY_SEALING_UNAVAILABLE', 'said'],
        [404, undefined, 'said'],
    ])('%s %s', (status, code, outcome) => expect(outcomeOf(status, code)).toBe(outcome))
})

test('a call without a method is a read', () => {
    expect([undefined, 'GET', 'get', 'HEAD', 'POST', 'DELETE', 'PUT', 'PATCH'].map(isRead)).toEqual([true, true, true, true, false, false, false, false])
})

/** Every call that names an entry of the list. A new one belongs here only if a second run on the server leaves what the first did. */
const NAMED: Record<string, string> = {
    'agentSpecService.renderAgentSpec': 'check',
    'agentSpecService.checkAgentSpec': 'check',
    'agentsService.checkAgentDraft': 'check',
    'connectorsService.previewSpecConnector': 'check',
    'connectorsService.discoverMcpConnector': 'check',
    'onboardUserService.onboardCustomer': 'sign-in',
    'codingPreferencesService.saveCodingPreference': 'setting',
    'requestAgentsService.putRequestAgentMapping': 'setting',
    'requestAgentsService.deleteRequestAgentMapping': 'setting',
    'saveAIConfigService.saveAIConfigPreferences': 'setting',
    'userService.updateDiscoverability': 'setting',
    'userService.acceptAiDataConsent': 'setting',
    'userService.completeOnboarding': 'setting',
    'customerToolsService.storeToolCredentials': 'provider-key',
    'customerToolsService.deleteToolCredentials': 'provider-key',
    'embeddingKeysService.storeEmbeddingKey': 'provider-key',
    'embeddingKeysService.deleteEmbeddingKey': 'provider-key',
    'storeCustomerVectorDBConfigService.storeCustomerVectorDBConfig': 'provider-key',
    'storeCustomerVendorApiKeysService.storeCustomerVendorApiKey': 'provider-key',
    'storeCustomerVendorApiKeysService.storeCustomerVendorConfig': 'provider-key',
    'devicesService.revokeDevice': 'mac-revoked',
    'conversationHistoryService.pinConversation': 'pin',
    'conversationHistoryService.unpinConversation': 'pin',
    'conversationHistoryService.markConversationRead': 'read-mark',
    'conversationHistoryService.assignConversationToProject': 'chat-project',
    'conversationHistoryService.unassignConversationFromProject': 'chat-project',
    'conversationHistoryService.renameProject': 'project-name',
    'conversationService.shareConversation': 'share',
    'instructionService.shareInstruction': 'share',
    'partService.sharePart': 'share',
    'moderationService.blockUser': 'block',
    'moderationService.unblockSharedItemOwner': 'block',
    'moderationService.unblockUser': 'block',
    'versioningService.saveDraft': 'draft-save',
    'cancelGenerationService.cancelGeneration': 'stop-reply',
    'attachmentService.uploadAttachment': 'file-upload',
    'generateTextStreamService.repeatsOfTurn': 'turn',
}

/**
 * Those that name nothing they change: they change nothing, can only be done and never undone, name the revision they
 * replace, or name one run or upload. A repeat of each other one could undo a newer change of the same thing.
 */
const ONE_WAY = [
    'agentSpecService.checkAgentSpec',
    'agentSpecService.renderAgentSpec',
    'agentsService.checkAgentDraft',
    'attachmentService.uploadAttachment',
    'cancelGenerationService.cancelGeneration',
    'connectorsService.discoverMcpConnector',
    'connectorsService.previewSpecConnector',
    'conversationHistoryService.markConversationRead',
    'devicesService.revokeDevice',
    'generateTextStreamService.repeatsOfTurn',
    'onboardUserService.onboardCustomer',
    'userService.acceptAiDataConsent',
    'userService.completeOnboarding',
    'versioningService.saveDraft',
]

test('the calls that may be sent again are these, and each entry of the list is one of them', () => {
    const src = join(__dirname, '..')
    const files = (readdirSync(src, { recursive: true } as never) as unknown as string[])
        .filter(file => /\.tsx?$/.test(file) && !/\.test\.tsx?$|^test\/|repeatRule\.ts$|apiUtils\.ts$/.test(file))
    const named: Record<string, string> = {}
    const unordered: string[] = []
    for (const file of files) {
        const text = readFileSync(join(src, file), 'utf8')
        for (const match of text.matchAll(/safeToRepeat: '([^']+)'/g)) {
            const caller = [...text.slice(0, match.index).matchAll(/^export (?:async function|function|const) (\w+)/gm)].pop()?.[1]
            named[`${file.replace(/^.*\/|\.tsx?$/g, '')}.${caller}`] = match[1]
            const options = text.slice(match.index, text.indexOf('\n\n', match.index))
            // A share also waits for the older change of the same access, which the server may still be at work on.
            const orders = match[1] === 'share' ? /^\s*\.\.\.accessChange\(.+\),$/m : /^\s*changes(: startChange\(.+\))?,$/m
            if (!orders.test(options)) unordered.push(`${file.replace(/^.*\/|\.tsx?$/g, '')}.${caller}`)
        }
        expect(text).not.toMatch(/safeToRepeat(?!: ')/)
    }
    expect(named).toEqual(NAMED)
    expect([...new Set(unordered)].sort()).toEqual(ONE_WAY)
    expect([...new Set(Object.values(named))].sort()).toEqual([...SAFE_CHANGES].sort())
})
