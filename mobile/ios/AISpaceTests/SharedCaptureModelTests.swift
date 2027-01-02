import Foundation
import Testing
#if canImport(UIKit)
import UIKit
#else
import AppKit
#endif
#if canImport(AISpace)
@testable import AISpace
#endif

@MainActor @Suite struct SharedCaptureModelTests {
    @Test func failedUploadKeepsFrozenPayloadAndRetryUsesSameID() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = SharedCaptureStore(directory: root)
        let space = Connection(name: "Test", url: URL(string: "https://example.com")!)
        try store.publish([space])
        let target = ScreenshotRules.Target(id: "notes/image", app: "notes", title: "Notes")
        let draft = SharedCaptureDraft(image: Data([0x89, 0x50, 0x4e, 0x47]), text: "Original", connection: space.id)
        try store.save(draft)
        var sent: [SharedCaptureDraft] = []
        let model = SharedCaptureModel(store: store, load: { _ in .init(image: true, targets: [target]) }, upload: { _, item, _ in
            sent.append(item)
            if sent.count == 1 { throw URLError(.timedOut) }
            return .init(label: "Saved note")
        })
        await model.edit(draft)
        #expect(model.canSave)
        await model.save()
        #expect(model.error != nil)
        #expect(try store.drafts().first?.attempted == true)
        model.changeText("Changed after timeout")
        model.changeTarget("other/image")
        await model.changeSpace(UUID())
        await model.save()
        #expect(sent.count == 2)
        #expect(sent[0] == sent[1])
        #expect(sent[0].id == draft.id)
        #expect(sent[0].text == "Original")
        #expect(model.receipt == "Saved note")
        #expect(try store.drafts().isEmpty)
    }

    @Test func staleTargetResponseCannotChangeNewlySelectedSpace() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = SharedCaptureStore(directory: root)
        let first = Connection(name: "First", url: URL(string: "https://one.example.com")!)
        let second = Connection(name: "Second", url: URL(string: "https://two.example.com")!)
        try store.publish([first, second])
        var waiting: CheckedContinuation<ScreenshotRules.Availability, Error>?
        let model = SharedCaptureModel(store: store, load: { space in
            if space.id == first.id { return try await withCheckedThrowingContinuation { waiting = $0 } }
            return .init(image: true, targets: [.init(id: "second/image", app: "second", title: "Second")])
        })
        let draft = SharedCaptureDraft(image: Data([0x89, 0x50, 0x4e, 0x47]), connection: first.id)
        try store.save(draft)
        let pending = Task { await model.edit(draft) }
        while waiting == nil { await Task.yield() }
        await model.changeSpace(second.id)
        waiting?.resume(returning: .init(image: true, targets: [.init(id: "first/image", app: "first", title: "First")]))
        await pending.value
        #expect(model.draft?.connection == second.id)
        #expect(model.draft?.target == "second/image")
        #expect(model.targets.map(\.id) == ["second/image"])
    }

    @Test func unavailableTargetNeverUploadsAndKeepsDraft() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = SharedCaptureStore(directory: root)
        let space = Connection(name: "Test", url: URL(string: "https://example.com")!)
        try store.publish([space])
        let draft = SharedCaptureDraft(image: Data([0x89, 0x50, 0x4e, 0x47]), connection: space.id)
        try store.save(draft)
        var uploads = 0
        let model = SharedCaptureModel(store: store, load: { _ in .init(image: false, targets: []) }, upload: { _, _, _ in
            uploads += 1
            return .init(label: "Unexpected")
        })
        await model.edit(draft)
        await model.save()
        #expect(!model.canSave)
        #expect(uploads == 0)
        #expect(try store.drafts() == [draft])
    }

    @Test func typingWritesTheDraftOnceItPauses() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = SharedCaptureStore(directory: root)
        let space = Connection(name: "Test", url: URL(string: "https://example.com")!)
        try store.publish([space])
        let target = ScreenshotRules.Target(id: "notes/image", app: "notes", title: "Notes")
        let draft = SharedCaptureDraft(image: Data([0x89, 0x50, 0x4e, 0x47]), connection: space.id)
        try store.save(draft)
        var sent: [SharedCaptureDraft] = []
        let model = SharedCaptureModel(store: store, textDelay: .seconds(60), load: { _ in .init(image: true, targets: [target]) },
                                       upload: { _, item, _ in sent.append(item); return .init(label: "Saved") })
        await model.edit(draft)
        model.changeText("N")
        model.changeText("Note")
        // Shown at once, not yet written: the file also carries the picture.
        #expect(model.draft?.text == "Note")
        #expect(try store.drafts().first?.text == "")
        model.flushText()
        #expect(try store.drafts().first?.text == "Note")
        // Save sends the note typed last even before the pause wrote it.
        model.changeText("Note, final")
        await model.save()
        #expect(sent.map(\.text) == ["Note, final"])

        let quick = SharedCaptureDraft(image: Data([0x89, 0x50, 0x4e, 0x47]), connection: space.id)
        try store.save(quick)
        let paused = SharedCaptureModel(store: store, textDelay: .milliseconds(10), load: { _ in .init(image: true, targets: [target]) })
        await paused.edit(quick)
        paused.changeText("Later")
        for _ in 0..<100 where try store.drafts().first?.text != "Later" { try await Task.sleep(for: .milliseconds(20)) }
        #expect(try store.drafts().first?.text == "Later")
    }

    @Test func boundedPreviewsPreserveAnAlreadySendablePNG() throws {
        #if !canImport(UIKit)
        let bitmap = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 3200, pixelsHigh: 1600,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0))
        let bytes = try #require(bitmap.representation(using: .png, properties: [:]))
        #else
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: CGSize(width: 3200, height: 1600), format: format).image { context in
            UIColor.systemBlue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 3200, height: 1600))
        }
        let bytes = try #require(image.pngData())
        #endif
        let prepared = try #require(CapturePicture.prepare(bytes))
        #expect(prepared.data == bytes)
        #expect(prepared.preview.size.width <= 2048)
        let thumbnail = try #require(CapturePicture.preview(bytes, maxPixelSize: 128))
        #expect(thumbnail.size.width <= 128)
        #expect(CapturePicture.prepare(Data("not an image".utf8)) == nil)
    }

    #if canImport(UIKit)
    @Test func sharedKeychainIsolatesSpacesAndClearsTheSession() throws {
        // This test needs the signed Simulator app's shared Keychain entitlement.
        let first = Connection(name: "First", url: URL(string: "https://capture.example.com")!)
        let second = Connection(name: "Second", url: first.url)
        defer { try? ShareAccess.clear(first); try? ShareAccess.clear(second) }
        let matching = try #require(HTTPCookie(properties: [.name: "session", .value: "fixture",
            .domain: "capture.example.com", .path: "/", .secure: "TRUE",
            .expires: Date().addingTimeInterval(60)]))
        let unrelated = try #require(HTTPCookie(properties: [.name: "sso", .value: "not-shared",
            .domain: "login.example.com", .path: "/"]))
        try ShareAccess.publish([matching, unrelated], for: first)
        let restored = try ShareAccess.cookies(for: first)
        #expect(restored.map(\.name) == ["session"])
        #expect(restored.first?.isSecure == true)
        #expect(restored.first?.expiresDate != nil)
        #expect(try ShareAccess.cookies(for: second).isEmpty)
        // The Home Screen widget has its own, for its routes.
        let elsewhere = try #require(HTTPCookie(properties: [.name: "capture", .value: "fixture", .domain: "capture.example.com", .path: "/api/capture"]))
        try ShareAccess.publish([matching, elsewhere], for: first)
        #expect(Set(try ShareAccess.cookies(for: first).map(\.name)) == ["session", "capture"])
        #expect(try ShareAccess.session(for: first, .widgets)?.map(\.name) == ["session"])
        #expect(try ShareAccess.session(for: second, .widgets) == nil)
        try ShareAccess.clear(first)
        #expect(try ShareAccess.cookies(for: first).isEmpty)
        #expect(try ShareAccess.session(for: first, .widgets) == nil)
    }

    /// A paired Space's device cookie reaches the widget, for its own host alone.
    @Test func aPairedDevicesCookieIsSharedWithTheWidget() throws {
        let paired = Connection(name: "Paired", url: URL(string: "https://abc.relay.example")!, isPaired: true)
        defer { try? ShareAccess.clear(paired) }
        let device = try #require(HTTPCookie(properties: [.name: "__Host-space_device", .value: "1.fixture", .domain: "abc.relay.example", .path: "/", .secure: "TRUE"]))
        let neighbour = try #require(HTTPCookie(properties: [.name: "__Host-space_device", .value: "2.fixture", .domain: "other.relay.example", .path: "/", .secure: "TRUE"]))
        try ShareAccess.publish([device, neighbour], for: paired)
        let restored = try #require(try ShareAccess.session(for: paired, .widgets))
        #expect(restored.map(\.value) == ["1.fixture"])
        let action = try #require(URL(string: "https://abc.relay.example/api/widgets/space/made-abcd1234/action"))
        #expect(Cookies.header(for: action, from: restored) == "__Host-space_device=1.fixture")
    }

    @Test func theSignInOfASpaceWithoutTLSIsSentToIt() throws {
        let home = Connection(name: "Home", url: URL(string: "http://192.168.1.20:8700")!)
        defer { try? ShareAccess.clear(home) }
        let cookie = try #require(HTTPCookie(properties: [.name: "session", .value: "fixture", .domain: "192.168.1.20", .path: "/"]))
        try ShareAccess.publish([cookie], for: home)
        let restored = try ShareAccess.cookies(for: home)
        #expect(Cookies.matching(restored, for: home.url.appendingPathComponent("api/capture/image")).map(\.name) == ["session"])
    }
    #endif
}
