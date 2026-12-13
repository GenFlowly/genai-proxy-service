import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { useToast } from '../../../context/ToastContext'
import { ICONS } from '../../../constants/icons'
import {
    CustomerTool,
    CustomerToolStatus,
    DryRunResult,
    dryRunCustomerTool,
    getCustomerTool,
    saveCustomerTool,
    withStatus,
} from '../../../services/customerToolsService'
import { serverMessageText } from '../../../utils/serverMessage'
import styles from './ToolsSettings.module.scss'

interface ApprovedTool {
    name: string
    description?: string
}

function approvedTools(tool: CustomerTool): ApprovedTool[] {
    try {
        const parsed = JSON.parse(tool.discoveredTools || '[]')
        return Array.isArray(parsed) ? parsed.filter((t): t is ApprovedTool => typeof t?.name === 'string') : []
    } catch {
        return []
    }
}

function serverAddress(tool: CustomerTool): string {
    try {
        return JSON.parse(tool.request)?.url || tool.originRef
    } catch {
        return tool.originRef
    }
}

interface McpToolPanelProps {
    tool: CustomerTool
    onChanged: () => Promise<void>
    onClose: () => void
}

/**
 * An MCP connector in Settings → Tools: the server and the tools approved when it was connected.
 * It's never opened in the HTTP editor, which would save it as an HTTP tool. Test is the server's
 * MCP dry run of the stored row (connect, compare the tool list); Turn on and off save the row as
 * it is, but for its status.
 */
export function McpToolPanel({ tool: initial, onChanged, onClose }: McpToolPanelProps): React.ReactElement {
    const { t } = useTranslation()
    const { getAccessTokenSilently } = useAuth()
    const { showToast } = useToast()
    const [tool, setTool] = useState(initial)
    const [result, setResult] = useState<DryRunResult | null>(null)
    const [testError, setTestError] = useState<string | null>(null)
    const [testing, setTesting] = useState(false)
    const [saving, setSaving] = useState(false)
    const tools = approvedTools(tool)
    const canActivate = !!result?.ok || !!tool.lastDryRunAt

    const handleTest = async () => {
        try {
            setTesting(true)
            setResult(null)
            setTestError(null)
            const token = await getAccessTokenSilently()
            // No definition: the server tests the stored connector, as an MCP server
            setResult(await dryRunCustomerTool(token, tool.name, { args: {} }))
            setTool(await getCustomerTool(token, tool.name))
        } catch (error: any) {
            console.error(error)
            setTestError(error.message || t('settingsPage.toolsSettings.dryRunErrorToast'))
        } finally {
            setTesting(false)
        }
    }

    const handleSetStatus = async (status: CustomerToolStatus) => {
        try {
            setSaving(true)
            const token = await getAccessTokenSilently()
            setTool(await saveCustomerTool(token, withStatus(tool, status)))
            showToast(status === 'active'
                ? t('settingsPage.toolsSettings.activatedToast')
                : t('settingsPage.toolsSettings.disabledToast'))
            await onChanged()
        } catch (error: any) {
            console.error(error)
            showToast(error.message || t('settingsPage.toolsSettings.saveErrorToast'))
        } finally {
            setSaving(false)
        }
    }

    return (
        <div className={styles.form} data-testid="mcp-tool-panel">
            <h3 className={styles.formTitle}>{tool.name}</h3>
            <section className={styles.section}>
                <p className={styles.fieldHelp}>{tool.description}</p>
                <span className={styles.fieldLabel}>{t('settingsPage.toolsSettings.mcpServerAddress')}</span>
                <pre className={styles.codeBlock} data-testid="mcp-server-address">{serverAddress(tool)}</pre>
            </section>
            <section className={styles.section}>
                <h4 className={styles.sectionTitle}>{t('settingsPage.toolsSettings.mcpApprovedTools', { count: tools.length })}</h4>
                <ul className={styles.mcpToolList} data-testid="mcp-approved-tools">
                    {tools.map(approved => (
                        <li key={approved.name}>
                            <strong>{approved.name}</strong>
                            {approved.description && <span className={styles.fieldHelp}>{approved.description}</span>}
                        </li>
                    ))}
                </ul>
            </section>
            <section className={`${styles.section} ${styles.dryRunSection}`}>
                <div className={styles.dryRunFooter}>
                    <PillButton
                        onClick={handleTest}
                        label={testing ? t('settingsPage.toolsSettings.dryRunningLabel') : t('settingsPage.toolsSettings.mcpTest')}
                        icon={ICONS.SEND}
                        disabled={testing || saving}
                        data-testid="mcp-test"
                    />
                    <span className={styles.dryRunHelp}>{t('settingsPage.toolsSettings.mcpTestHelp')}</span>
                </div>
                {testError && (
                    <div className={styles.dryRunError} data-testid="mcp-test-error">
                        <p className={styles.dryRunErrorTitle}>{t('settingsPage.toolsSettings.dryRunErrorTitle')}</p>
                        <p className={styles.dryRunErrorDetail}>{testError}</p>
                    </div>
                )}
                {result && (
                    <div className={styles.dryRunPanel} data-testid="mcp-test-result">
                        <p className={result.ok ? styles.dryRunOk : styles.dryRunFailed}>
                            {result.ok ? t('settingsPage.toolsSettings.mcpTestPassed') : t('settingsPage.toolsSettings.mcpTestFailed')}
                        </p>
                        {result.error && <p className={styles.dryRunErrorDetail}>{serverMessageText(result)}</p>}
                        {result.model_sees && <pre className={`${styles.codeBlock} ${styles.modelTextBlock}`}>{result.model_sees}</pre>}
                    </div>
                )}
            </section>
            <div className={styles.formFooter}>
                {tool.status === 'active' ? (
                    <PillButton
                        onClick={() => handleSetStatus('disabled')}
                        label={t('settingsPage.toolsSettings.disable')}
                        variant="secondary"
                        disabled={saving || testing}
                        data-testid="mcp-disable"
                    />
                ) : (
                    <PillButton
                        onClick={() => handleSetStatus('active')}
                        label={t('settingsPage.toolsSettings.activate')}
                        disabled={!canActivate || saving || testing}
                        data-testid="mcp-activate"
                    />
                )}
                <PillButton
                    onClick={onClose}
                    label={t('settingsPage.toolsSettings.mcpClose')}
                    variant="secondary"
                    disabled={saving || testing}
                    data-testid="mcp-close"
                />
                {!canActivate && <span className={styles.dryRunHelp}>{t('settingsPage.toolsSettings.mcpActivateHelp')}</span>}
            </div>
        </div>
    )
}
