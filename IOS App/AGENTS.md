# IOS App: contract for the iPhone and iPad app (SwiftUI)

Read the root `AGENTS.md` first. The app holds the user's session and caches conversations and
memories on a device that can be lost, backed up or handed to someone else.

## Layout (`AI Wrapper/`)

- Project `AI Wrapper.xcodeproj`, scheme "AI Wrapper", targets "AI Wrapper", "AI WrapperTests",
  "AI WrapperUITests".
- `Auth/` (`Keychain.swift`, `Auth0Service.swift`), `State/` (`AuthStore`, `ConversationStore`,
  `MemoriesStore`, ...), `Persistence/` (`CacheStore.swift`, SwiftData), `Networking/`
  (`APIClient`, `ServerMessage.swift`), `Views/Markdown/` (`MarkdownTextView.swift`,
  `MarkdownDocument.swift`), `Services/` (`CredentialSealing.swift`).
- `BuildSettings/`: `Debug.xcconfig` and `Release.xcconfig` include an environment from
  `Environments/{local,development,production}.xcconfig`; `CI.xcconfig` is written by fastlane and
  never committed.

## Rules

- Keychain: every item uses `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` (or
  `...AfterFirstUnlockThisDeviceOnly` where a background refresh needs it). Semgrep
  `ios-keychain-not-device-only` flags the migrating classes.
- Links: only `http`, `https` and `mailto` leave the app. Check `url.scheme` before
  `UIApplication.shared.open` (semgrep `ios-open-url-no-allowlist`); model-written and shared
  links never open another app's scheme.
- Pasteboard: copy with `UIPasteboard.general.setItems(..., options: [.localOnly: true,
  .expirationDate: ...])`, never `UIPasteboard.general.string =` (semgrep
  `ios-pasteboard-general`); never copy keys or tokens.
- Stores: drafts and every other cache live only in the protected store (`CacheStore`: complete
  file protection set on each store file, folder excluded from backup), never in UserDefaults,
  `Library/Caches` or `tmp`; `URLCache.shared` is memory-only. Sign-out deletes the store's files,
  not just its rows. Hide PHI from the app switcher.
- Attachments open in the app (`AttachmentFiles` + Quick Look), never in Safari: downloaded with
  the ephemeral session into a protected folder under `tmp` that is deleted when the preview
  closes and at launch.
- Images in markdown never load from the network (`MarkdownDocument.swift` turns them into links).
- Debug builds point at development, Release at production. Never put a production token in a
  simulator, a test argument or a log.
- Server errors are message codes: add the text to `en.lproj/Localizable.strings` when the
  proxy adds a code (`AI WrapperTests/ServerMessageTests.swift` checks parity with the web).

## Commands

```sh
cd "IOS App"
xcodebuild test -project "AI Wrapper.xcodeproj" -scheme "AI Wrapper" \
  -destination "platform=iOS Simulator,id=<simulator id>" -derivedDataPath build/dd-test \
  -xcconfig "BuildSettings/Environments/development.xcconfig" \
  -only-testing:"AI WrapperTests" CODE_SIGNING_ALLOWED=NO -quiet
fastlane ios unit_tests stage:development     # the same through fastlane
```

`.husky/pre-push` runs the unit tests when a push changes this folder. Run them with its command as it
is, never with `-parallel-testing-enabled NO`: that runs them one at a time, and hides the tests that
disturb each other. They run side by side in one app and share its main thread, its stores and its
keyboard:

- A test that clears a shared store does it without waiting in between, and puts the rows of the others
  back (`LogoutWipeTests`).
- Wait for what should happen (`settle`), not for a fixed time: the others can hold the main thread for
  many seconds.
- A text field that takes the focus gets an empty `inputView`, so that no keyboard moves another test's page.

Use a throwaway simulator for test runs and delete it afterwards; check a Release build before a
release (`fastlane ios release` runs in CI only).
