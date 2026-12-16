import { Navigate, Route, Routes } from 'react-router-dom'
import OverviewPage from './pages/OverviewPage'
import SystemApiKeysPage from './pages/SystemApiKeysPage'
import InstructionsPage from './pages/InstructionsPage'
import InstructionDetailPage from './pages/InstructionDetailPage'
import AgentsPage from './pages/AgentsPage'
import AgentEditorRoute from './pages/AgentEditorPage'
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
            <Route path="/default-agents" element={<AgentsPage />} />
            <Route path="/default-agents/default-graph" element={<AgentEditorRoute kind="default" />} />
            <Route path="/default-agents/agent/:graphId" element={<AgentEditorRoute kind="agent" />} />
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
