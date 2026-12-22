import { Navigate, Route, Routes } from 'react-router-dom'
import OverviewPage from './pages/OverviewPage'
import SystemKeysPage from './pages/SystemKeysPage'
import VectorDbPage from './pages/VectorDbPage'
import InstructionsPage from './pages/InstructionsPage'
import InstructionDetailPage from './pages/InstructionDetailPage'
import AgentsPage from './pages/AgentsPage'
import AgentEditorRoute from './pages/AgentEditorPage'
import AgentHistoryPage from './pages/AgentHistoryPage'
import DefaultActionsPage from './pages/DefaultActionsPage'
import VendorAllowlistPage from './pages/VendorAllowlistPage'
import UsageRateCardPage from './pages/UsageRateCardPage'
import ReportsPage from './pages/ReportsPage'
import MaintenancePage from './pages/MaintenancePage'
import CustomersPage from './pages/CustomersPage'
import CustomerUsagePage from './pages/CustomerUsagePage'
import { HOME_PATH } from './shell/navConfig'

/** Every page's URL. Old URLs redirect to where their page lives now. */
export default function AdminRoutes() {
    return (
        <Routes>
            <Route path="/overview" element={<OverviewPage />} />
            <Route path="/customers" element={<CustomersPage />} />
            <Route path="/customers/:customerId" element={<CustomerUsagePage />} />
            <Route path="/system-api-keys" element={<SystemKeysPage key="LLM" kind="LLM" />} />
            <Route path="/system-api-keys/embeddings" element={<SystemKeysPage key="EMBEDDING" kind="EMBEDDING" />} />
            <Route path="/system-api-keys/vector-db" element={<VectorDbPage />} />
            <Route path="/vendor-allowlist" element={<VendorAllowlistPage />} />
            <Route path="/instructions" element={<InstructionsPage />} />
            <Route path="/instructions/:instructionId" element={<InstructionDetailPage />} />
            <Route path="/default-agents" element={<AgentsPage />} />
            <Route path="/default-agents/default-graph" element={<AgentEditorRoute kind="default" />} />
            <Route path="/default-agents/default-graph/history" element={<AgentHistoryPage kind="default" />} />
            <Route path="/default-agents/agent/:graphId" element={<AgentEditorRoute kind="agent" />} />
            <Route path="/default-agents/agent/:graphId/history" element={<AgentHistoryPage kind="agent" />} />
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
