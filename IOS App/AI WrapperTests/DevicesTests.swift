import Foundation
import Testing
@testable import AI_Wrapper

/// Settings › Account › Devices (UA-636): the list as the server sends it, Revoke behind its
/// confirmation, and the empty and error states.
@MainActor
struct DevicesTests {
    nonisolated private static let list = """
    {"devices":[
    {"id":"7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f","name":"Studio","appVersion":"0.4.2","registeredAt":"2026-12-20T10:00:00Z",\
    "lastSeenAt":"2026-12-24T09:30:00Z","revokedAt":null,"current":false},
    {"id":"2b1d0c7e-2a6f-4e0f-9d3c-8b7a6e5f4d3c","name":"Old MacBook","appVersion":"","registeredAt":"2026-11-02T08:00:00Z",\
    "lastSeenAt":null,"revokedAt":"2026-12-01T12:00:00Z","current":false}
    ]}
    """

    nonisolated private static func devices(_ json: String = list) throws -> [CustomerDevice] {
        try JSONDecoder().decode(ListDevicesResponse.self, from: Data(json.utf8)).devices
    }

    /// A server whose list and revoke answers the test scripts; every call is noted.
    nonisolated private final class FakeServer {
        var devices: [CustomerDevice]
        var listFails = false
        var revokeFails: Error?
        var calls: [String] = []

        init(_ devices: [CustomerDevice]) {
            self.devices = devices
        }

        var client: DevicesClient {
            DevicesClient(
                list: { token in
                    self.calls.append("list \(token)")
                    if self.listFails { throw APIError(status: 500, message: "Internal Server Error") }
                    return self.devices
                },
                revoke: { token, id in
                    self.calls.append("revoke \(id) \(token)")
                    if let error = self.revokeFails { throw error }
                    guard let at = self.devices.firstIndex(where: { $0.id == id }) else { throw APIError(status: 404, message: "Not Found") }
                    self.devices[at].revokedAt = "2026-12-24T10:00:00Z"
                    return self.devices[at]
                }
            )
        }
    }

    @Test func theListIsReadWithItsRevokedStateAndNoCurrentMarkOnAPhone() throws {
        let devices = try Self.devices()
        #expect(devices.map(\.name) == ["Studio", "Old MacBook"])
        #expect(!devices[0].isRevoked)
        #expect(devices[1].isRevoked)
        #expect(devices.allSatisfy { $0.current != true })
        #expect(devices[1].lastSeenAt == nil)
    }

    @Test func theRowNamesTheVersionTheRegistrationDateAndWhenItWasLastSeen() throws {
        let devices = try Self.devices()
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        let now = ISO8601DateFormatter().date(from: "2026-12-24T12:00:00Z")!
        let studio = DevicesViewModel.meta(devices[0], now: now, calendar: utc)
        #expect(studio.hasPrefix("App version 0.4.2 · Registered "))
        #expect(studio.hasSuffix(" · Last seen 9:30 AM"))
        #expect(DevicesViewModel.meta(devices[1], now: now, calendar: utc).hasPrefix("App version — · Registered "))
        #expect(DevicesViewModel.meta(devices[1], now: now, calendar: utc).hasSuffix(" · Last seen —"))
    }

    @Test func loadingListsTheDevicesAndAFailureIsAnErrorStateUntilRetried() async throws {
        let server = FakeServer(try Self.devices())
        let model = DevicesViewModel(client: server.client)
        #expect(model.isLoading)

        server.listFails = true
        await model.load(token: "t1")
        #expect(!model.isLoading)
        #expect(model.failed)
        #expect(model.devices.isEmpty)

        server.listFails = false
        await model.load(token: "t1")
        #expect(!model.failed)
        #expect(model.devices.map(\.name) == ["Studio", "Old MacBook"])
        #expect(server.calls == ["list t1", "list t1"])

        await model.load(token: nil)
        #expect(model.failed, "without a sign-in there is nothing to list")
    }

    @Test func anEmptyAccountIsNotAnError() async throws {
        let model = DevicesViewModel(client: FakeServer([]).client)
        await model.load(token: "t1")
        #expect(!model.failed)
        #expect(model.devices.isEmpty)
    }

    @Test func revokeAsksFirstThenRevokesTheOneMacAndMarksItRevoked() async throws {
        let server = FakeServer(try Self.devices())
        let model = DevicesViewModel(client: server.client)
        await model.load(token: "t1")
        let studio = model.devices[0]

        #expect(await model.confirmRevoke(token: "t1") == nil, "nothing was asked about yet")
        model.askRevoke(studio)
        #expect(model.revoking == studio)
        #expect(server.calls == ["list t1"], "asking changes nothing on the server")

        model.cancelRevoke()
        #expect(model.revoking == nil)

        model.askRevoke(studio)
        let toast = await model.confirmRevoke(token: "t1")
        #expect(toast == "Studio was revoked.")
        #expect(model.revoking == nil)
        #expect(model.revokeError == nil)
        #expect(server.calls == ["list t1", "revoke \(studio.id) t1"])
        #expect(model.devices[0].isRevoked)
        #expect(model.devices[1].name == "Old MacBook")
    }

    @Test func aRefusedRevokeKeepsTheDialogOpenWithTheServersWords() async throws {
        let server = FakeServer(try Self.devices())
        let model = DevicesViewModel(client: server.client)
        await model.load(token: "t1")
        model.askRevoke(model.devices[0])

        server.revokeFails = APIError(status: 404, message: "Not Found", body: Data(#"{"error":"x","code":"DEVICE_NOT_FOUND","params":{"deviceId":"7f1c"}}"#.utf8))
        #expect(await model.confirmRevoke(token: "t1") == nil)
        #expect(model.revoking != nil)
        #expect(model.revokeError == "No Mac '7f1c' is registered on this account.")
        #expect(!model.devices[0].isRevoked)

        server.revokeFails = URLError(.notConnectedToInternet)
        #expect(await model.confirmRevoke(token: "t1") == nil)
        #expect(model.revokeError == "Couldn't load your devices.")

        #expect(await model.confirmRevoke(token: nil) == nil)
        #expect(model.revokeError == "Couldn't load your devices.")
        #expect(model.revoking != nil)
    }

    @Test func theConfirmationSentenceIsTheWebsWordForWord() {
        #expect(L("settingsPage.devices.confirmText") == "Revoking stops new keys reaching it and removes its keys the next time it connects. If the Mac is lost, also change your keys with each provider.")
        #expect(L("settingsPage.devices.confirmTitle", ["name": "Studio"]) == "Revoke Studio?")
    }
}
