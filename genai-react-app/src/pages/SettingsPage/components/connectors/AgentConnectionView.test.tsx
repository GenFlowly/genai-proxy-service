import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { AgentConnectionView } from './AgentConnectionView'
import type { MacAgentConnection, MacHarnessConnections } from '../../../../utils/macBridge'

const harness: MacHarnessConnections = { harness: 'claude-code', name: 'Claude Code', connections: [] }

const grafana = (over: Partial<MacAgentConnection> = {}): MacAgentConnection => ({
    id: 'claude-code:user:grafana', holder: 'claude-code', harness: 'claude-code', name: 'grafana', kind: 'mac', scope: 'user',
    command: { program: 'docker', args: ['run', 'mcp/grafana'] }, envNames: [], headerNames: [],
    status: 'connected', on: true, permissions: {}, ...over,
})

const renderView = (connection: MacAgentConnection, handlers: Partial<React.ComponentProps<typeof AgentConnectionView>> = {}) => {
    const onSetOn = jest.fn()
    const onSetPermission = jest.fn()
    render(<AgentConnectionView harness={harness} connection={connection} onBack={jest.fn()} onSetOn={onSetOn} onSetPermission={onSetPermission} {...handlers} />)
    return { onSetOn, onSetPermission }
}

/** One of the person's own Claude Code connections, opened on the Connectors page (UA-944, UA-957). */
describe('an agent\'s connection, opened', () => {
    it('turns it off for Unbiase runs with its switch', () => {
        const { onSetOn } = renderView(grafana())
        fireEvent.click(screen.getByTestId('agent-view-switch'))
        expect(onSetOn).toHaveBeenCalledWith(false)
    })

    it('says its tools show after a run uses it, while none are known', () => {
        renderView(grafana())
        expect(screen.getByTestId('agent-view-tools-later')).toHaveTextContent('after a Claude Code run uses it')
        expect(screen.queryByTestId('agent-view-tools')).not.toBeInTheDocument()
    })

    it('lists the tools a run loaded, each with Allow, Ask or Off, and keeps the choice made', () => {
        const { onSetPermission } = renderView(grafana({ tools: [{ name: 'search_dashboards' }, { name: 'update_dashboard' }], permissions: { search_dashboards: 'allow' } }))
        expect(screen.queryByTestId('agent-view-tools-later')).not.toBeInTheDocument()
        const update = screen.getByTestId('agent-tool-update_dashboard')
        const off = Array.from(update.querySelectorAll('button, [role="radio"], label')).find(element => element.textContent?.trim() === 'Off')
        expect(off).toBeDefined()
        fireEvent.click(off!)
        expect(onSetPermission).toHaveBeenCalledWith('update_dashboard', 'off')
        expect(onSetPermission).not.toHaveBeenCalledWith('search_dashboards', expect.anything())
    })

    it('shows the permissions without a way to change them where the Mac app can\'t keep them', () => {
        renderView(grafana({ tools: [{ name: 'search_dashboards' }] }), { onSetPermission: undefined })
        expect(screen.getByTestId('agent-tool-permission-search_dashboards')).toHaveTextContent('Ask')
    })
})
