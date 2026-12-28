import Foundation

extension AuthStore {
    /// What the app holds in memory of a person goes when they sign out, before anything of the next one is there.
    func forgetOnLogout(
        ai: AIStore, conversation: ConversationStore, history: HistoryStore, memories: MemoriesStore, toasts: ToastCenter,
        nextRouter: @escaping (AppRouter) -> Void
    ) {
        onLogout = {
            conversation.resetConversation()
            history.clear()
            memories.clear()
            ai.attach(customerId: nil)
            nextRouter(AppRouter())
            toasts.clear()
            // It lies on the window, over every page.
            CitationTooltipPresenter.shared.close()
        }
    }
}
