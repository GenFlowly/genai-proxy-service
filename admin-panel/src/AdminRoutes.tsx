import { Navigate, Route, Routes } from 'react-router-dom'
import OverviewPage from './pages/OverviewPage'
import SystemApiKeysPage from './pages/SystemApiKeysPage'
import InstructionsPage from './pages/InstructionsPage'
import InstructionDetailPage from './pages/InstructionDetailPage'
import DefaultAgentsPage from './pages/DefaultAgentsPage'
import DefaultGraphPage from './pages/DefaultGraphPage'
import AgentGraphEditorPage from './pages/AgentGraphEditorPage'
import DefaultActionsPage from './pages/DefaultActionsPage'
import VendorAllowlistPage from './pages/VendorAllowlistPage'
import UsageRateCardPage from './pages/UsageRateCardPage'
import ReportsPage from './pages/ReportsPage'
import MaintenancePage from './pages/MaintenancePage'
import DesktopOnly from './shell/DesktopOnly'
import { HOME_PATH } from './shell/navConfig'

/** Every page's URL. Old URLs redirect to where their page lives now. */
export default function AdminRoutes() {
    return (
        <Routes>
            <Route path="/overview" element={<OverviewPage />} />
            <Route path="/system-api-keys" element={<SystemApiKeysPage />} />
            <Route path="/vendor-allowlist" element={<VendorAllowlistPage />} />
            <Route path="/instructions" element={<InstructionsPage />} />
            <Route
                path="/instructions/:instructionId"
                element={<DesktopOnly title="Instruction" subject="Instructions"><InstructionDetailPage /></DesktopOnly>}
            />
            <Route path="/default-agents" element={<DefaultAgentsPage />} />
            <Route
                path="/default-agents/default-graph"
                element={<DesktopOnly title="Default graph" subject="Agents"><DefaultGraphPage /></DesktopOnly>}
            />
            <Route
                path="/default-agents/agent/:graphId"
                element={<DesktopOnly title="Agent" subject="Agents"><AgentGraphEditorPage /></DesktopOnly>}
            />
            <Route path="/mappings" element={<DefaultActionsPage />} />
            <Route path="/default-agents/mappings" element={<Navigate to="/mappings" replace />} />
            <Route path="/usage-rate-card" element={<UsageRateCardPage />} />
            <Route path="/reports" element={<ReportsPage />} />
            <Route path="/maintenance" element={<MaintenancePage />} />
            <Route path="/request-agents" element={<Navigate to="/default-agents" replace />} />
            <Route path="/default-graph" element={<Navigate to="/default-agents" replace />} />
            <Route path="*" element={<Navigate to={HOME_PATH} replace />} />
        </Routes>
    )
}
