import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useToast } from '../../../../context/ToastContext'
import { bridgeErrorCode, bridgeErrorText } from '../../../../utils/serverMessage'
import { MacAgentConnection, MacHarnessConnections, MacToolPermission, agentConnectionsBridge } from '../../../../utils/macBridge'

export type AgentListing =
    | { status: 'none' }
    | { status: 'loading' }
    | { status: 'failed' }
    | { status: 'ready'; harnesses: MacHarnessConnections[] }

/** Applies `edit` to the one connection with this id. */
const editConnection = (harnesses: MacHarnessConnections[], id: string, edit: (connection: MacAgentConnection) => MacAgentConnection) => (
    harnesses.map(harness => ({ ...harness, connections: harness.connections.map(connection => (connection.id === id ? edit(connection) : connection)) }))
)

/**
 * The coding agents' own connections on this Mac, through the Mac app (`none` on the website and in
 * a Mac app older than them). Read when the page opens and again when its window gets the focus
 * back, since the person signs in or out of a server in the agent itself; nothing polls. A switch
 * or a permission is shown changed at once and put back if the Mac app refuses it.
 */
export function useAgentConnections() {
    const { t, i18n } = useTranslation()
    const { showToast } = useToast()
    const bridge = useMemo(() => agentConnectionsBridge(), [])
    const [listing, setListing] = useState<AgentListing>(bridge ? { status: 'loading' } : { status: 'none' })
    const shown = useRef(listing)
    const show = useCallback((next: AgentListing) => {
        shown.current = next
        setListing(next)
    }, [])
    const reading = useRef(false)

    const load = useCallback(async () => {
        if (!bridge || reading.current) return
        reading.current = true
        try {
            const { harnesses } = await bridge.agentConnections()
            show({ status: 'ready', harnesses })
        } catch (error) {
            console.error(error)
            if (shown.current.status !== 'ready') show({ status: 'failed' })
        } finally {
            reading.current = false
        }
    }, [bridge, show])

    useEffect(() => {
        void load()
        const reload = () => void load()
        window.addEventListener('focus', reload)
        return () => window.removeEventListener('focus', reload)
    }, [load])

    const change = useCallback(async (id: string, edit: (connection: MacAgentConnection) => MacAgentConnection, send: () => Promise<unknown>) => {
        const before = shown.current
        if (before.status !== 'ready') return
        show({ status: 'ready', harnesses: editConnection(before.harnesses, id, edit) })
        try {
            await send()
        } catch (error) {
            console.error(error)
            show(before)
            const code = bridgeErrorCode(error)
            showToast(code && i18n.exists(`settingsPage.connectorsSettings.agentErrors.${code}`)
                ? t(`settingsPage.connectorsSettings.agentErrors.${code}`)
                : bridgeErrorText(error, t('settingsPage.connectorsSettings.agentChangeErrorToast')))
        }
    }, [show, showToast, t, i18n])

    const setOn = useCallback((id: string, on: boolean) => (
        bridge ? change(id, connection => ({ ...connection, on }), () => bridge.setAgentConnectionOn(id, on)) : Promise.resolve()
    ), [bridge, change])

    const setPermission = useCallback((id: string, tool: string, permission: MacToolPermission) => {
        const send = bridge?.setAgentConnectionPermission
        if (!send) return Promise.resolve()
        return change(
            id,
            connection => ({ ...connection, permissions: { ...connection.permissions, [tool]: permission } }),
            () => send(id, tool, permission)
        )
    }, [bridge, change])

    return { listing, setOn, setPermission: bridge?.setAgentConnectionPermission ? setPermission : undefined, reload: load }
}
