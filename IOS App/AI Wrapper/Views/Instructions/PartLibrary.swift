import Foundation

/// Publish to the Library is a share with everyone; Unpublish takes it back.
@MainActor
enum PartLibrary {
    /// `read` gives the part as the server has it afterwards. It is read as well when nobody knows whether the change was
    /// made: until then the page and the lists show who could use it before.
    static func set(_ part: PartResponse, isIn: Bool, auth: AuthStore, toasts: ToastCenter, read: () async -> PartResponse?) async {
        let session = auth.session
        let background = BackgroundTime("sharing")
        defer { background.end() }
        let access = Access(item: .part(part.id), customerId: PublicShare.customerId, role: isIn ? "VIEW" : nil)
        guard let answer = await auth.ask({ try await SharingService.setAccess(access, of: PublicShare.user, token: $0) }) else { return }
        do {
            let failure = try answer.get()
            if let failure, !failure.mayBeDone {
                toasts.showToast(failure.isPartGone ? SharingFailure.text([failure])
                    : ModerationRefusal(error: failure.error)?.shareMessage ?? failure.error.changeFailure(L("instructionsPage.partPage.publishFailed")))
                return
            }
            if let failure {
                toasts.showToast(SharingFailure.text([failure]), duration: 8)
            } else {
                toasts.showToast(L(isIn ? "instructionsPage.part.published" : "instructionsPage.part.unpublished", ["name": part.name]))
            }
            if let fresh = await read(), session == auth.session { auth.updatePart(fresh) }
        } catch where error.isReplaced {
        } catch {
            toasts.showToast(error.changeFailure(L("instructionsPage.partPage.publishFailed")))
        }
    }
}
