import CryptoKit
import UIKit
import UniformTypeIdentifiers
import XCTest

private let suffix = "ts.net"
private let host = ["storage", "tail-example", suffix].joined(separator: ".")
private let base = "https://" + host + "/ratbox"

private func newSigner() -> RatboxSigner {
    let key = P256.Signing.PrivateKey()
    return RatboxSigner(
        publicKey: key.publicKey, sign: { try ES256.normalize(key.signature(for: $0).rawRepresentation) })
}

// Independent upload model. The first attempt loses the response for one part, then
// the completion response. On retry only missing parts may be sent, with fresh claims.
private actor UploadModel {
    struct Record {
        let intent: Value
        var parts: [Int: Data] = [:]
        var saved: Value?
    }

    let signer: RatboxSigner
    var records: [String: Record] = [:]
    var nonces = Set<String>()
    var droppedPart = false
    var droppedReceipt = false

    init(signer: RatboxSigner) { self.signer = signer }

    private func verify(_ request: URLRequest, _ action: String) throws {
        let authorization = try XCTUnwrap(request.value(forHTTPHeaderField: "Authorization"))
        XCTAssertTrue(authorization.hasPrefix("Bearer "))
        let parts = authorization.dropFirst(7).split(separator: ".").map(String.init)
        guard parts.count == 3 else { throw RatboxIssue.authorization }
        let header = try Value.json(Data(base64url: parts[0]))
        XCTAssertEqual(header["alg"], .string("ES256"))
        let claims = try Value.json(Data(base64url: parts[1]))
        XCTAssertTrue(nonces.insert(try claims.required("jti").text).inserted)
        XCTAssertEqual(claims["aud"], .string("did:web:" + host + ":ratbox#ratbox"))
        XCTAssertEqual(claims["iss"], .string(signer.did))
        XCTAssertEqual(claims["lxm"], .string("app.ratbox." + action))
        XCTAssertEqual(try claims.required("exp").number - claims.required("iat").number, 60)
        let sig = try P256.Signing.ECDSASignature(rawRepresentation: Data(base64url: parts[2]))
        let enrollment = try Value.json(Data(signer.enrollment().utf8)).required("result")
        XCTAssertEqual(enrollment["access"], .string("read"))
        let document = try enrollment.required("document")
        XCTAssertEqual(document["id"], .string(signer.did))
        XCTAssertEqual(document["authentication"], .array([.string(signer.did + "#atproto")]))
        guard case .array(let methods) = document["verificationMethod"], methods.count == 1,
            let method = methods.first, let jwk = method["publicKeyJwk"]
        else { throw RatboxIssue.identity }
        XCTAssertEqual(method["id"], header["kid"])
        XCTAssertEqual(method["controller"], .string(signer.did))
        XCTAssertEqual(jwk["crv"], .string("P-256"))
        XCTAssertEqual(jwk["kty"], .string("EC"))
        XCTAssertNil(jwk["d"])
        let x = try Data(base64url: jwk.required("x").text)
        let y = try Data(base64url: jwk.required("y").text)
        let key = try P256.Signing.PublicKey(x963Representation: Data([4]) + x + y)
        XCTAssertTrue(ES256.lowS(sig.rawRepresentation))
        XCTAssertTrue(key.isValidSignature(sig, for: Data(parts.prefix(2).joined(separator: ".").utf8)))
    }

    func request(_ request: URLRequest) async throws -> (Int, Data) {
        let url = try XCTUnwrap(request.url?.absoluteString)
        let uploads = base + "/v1/uploads"
        XCTAssertTrue(url.hasPrefix(uploads))
        if url == uploads {
            try verify(request, "reserve")
            XCTAssertEqual(request.httpMethod, "POST")
            let intent = try Value.json(XCTUnwrap(request.httpBody))
            let requestID = try intent.required("requestId").text
            let key = SHA256.hash(data: Data(requestID.utf8)).map { String(format: "%02x", $0) }.joined()
            let record = records[key, default: Record(intent: intent)]
            XCTAssertEqual(record.intent, intent)
            records[key] = record
            return (
                200,
                try Value.map([
                    "ticket": .string(key), "complete": .bool(record.saved != nil), "saved": record.saved ?? .null,
                    "parts": .array(record.parts.keys.map { .int(Int64($0)) }),
                ]).jsonData()
            )
        }
        let path = url.dropFirst(uploads.count).split(separator: "/").map(String.init)
        let key = try XCTUnwrap(path.first)
        var record = try XCTUnwrap(records[key])
        if path.last == "finish" {
            try verify(request, "finish")
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertNil(record.saved)
            let all = record.parts.keys.sorted().reduce(into: Data()) { $0.append(record.parts[$1]!) }
            let sha = SHA256.hash(data: all).map { String(format: "%02x", $0) }.joined()
            XCTAssertEqual(record.intent["sha256"], .string(sha))
            XCTAssertEqual(record.intent["bytes"], .int(Int64(all.count)))
            var receipt = try record.intent.object()
            receipt["ref"] = .string("rb_" + String(key.prefix(32)) + "@1")
            receipt["actor"] = .string(signer.did)
            receipt["createdAt"] = .int(42)
            record.saved = .map(receipt)
            records[key] = record
            if !droppedReceipt && record.parts.count > 1 {
                droppedReceipt = true
                throw RatboxIssue.offline
            }
            return (200, try Value.map(receipt).jsonData())
        }
        try verify(request, "part")
        XCTAssertEqual(path.count, 3)
        XCTAssertEqual(path[1], "parts")
        XCTAssertEqual(request.httpMethod, "PUT")
        let n = try XCTUnwrap(Int(try XCTUnwrap(path.last)))
        XCTAssertNil(record.parts[n])
        let bytes = try XCTUnwrap(request.httpBody)
        XCTAssertLessThanOrEqual(bytes.count, 8 * 1024 * 1024)
        record.parts[n] = bytes
        records[key] = record
        if !droppedPart && bytes.count == 8 * 1024 * 1024 {
            droppedPart = true
            throw RatboxIssue.offline
        }
        return (200, try Value.map(["part": .int(Int64(n))]).jsonData())
    }
}

@MainActor
final class RatboxShareTests: XCTestCase {
    func testShareCardHasDistinctLightAndDarkLogosInTheExtensionBundle() throws {
        let plugins = try XCTUnwrap(Bundle.main.builtInPlugInsURL)
        let action = try XCTUnwrap(Bundle(url: plugins.appendingPathComponent("RatboxShare.appex")))
        func logo(_ style: UIUserInterfaceStyle) throws -> Data {
            let traits = UITraitCollection(userInterfaceStyle: style)
            let image = try XCTUnwrap(UIImage(named: "RatboxMark", in: action, compatibleWith: traits))
            return try XCTUnwrap(image.pngData())
        }
        XCTAssertNotEqual(try logo(.light), try logo(.dark))
    }

    func testEmbeddedActionAppearsForSafariAndMixedFiles() throws {
        let plugins = try XCTUnwrap(Bundle.main.builtInPlugInsURL)
        let action = try XCTUnwrap(Bundle(url: plugins.appendingPathComponent("RatboxShare.appex")))
        let point = try XCTUnwrap(action.infoDictionary?["NSExtension"] as? [String: Any])
        XCTAssertEqual(point["NSExtensionPointIdentifier"] as? String, "com.apple.ui-services")
        XCTAssertEqual(action.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String, "Save to Ratbox")
        XCTAssertEqual(action.bundleIdentifier, try XCTUnwrap(Bundle.main.bundleIdentifier) + ".ratbox")
        XCTAssertEqual(point["NSExtensionPrincipalClass"] as? String, "RatboxShare.ShareViewController")
        let configured = try XCTUnwrap(action.object(forInfoDictionaryKey: "RatboxURL") as? String)
        XCTAssertNoThrow(try RatboxEndpoint(configured))
        let attributes = try XCTUnwrap(point["NSExtensionAttributes"] as? [String: Any])
        let rule = NSPredicate(format: try XCTUnwrap(attributes["NSExtensionActivationRule"] as? String))
        func offered(_ items: [[[UTType]]]) -> Bool {
            let share = items.map { attachments in
                ["attachments": attachments.map { ["registeredTypeIdentifiers": $0.map(\.identifier)] }]
            }
            return rule.evaluate(with: ["extensionItems": share])
        }
        XCTAssertTrue(offered([[[.url, .plainText]]]))
        XCTAssertTrue(offered([[[.pdf], [.png], [.fileURL]], [[.movie], [.data], [.plainText]]]))
        XCTAssertFalse(offered([]))
        XCTAssertFalse(offered([[[.pdf], []]]))
    }

    func testCanonicalTailnetLinksAndAudienceForEveryEndpointForm() throws {
        for prefix in ["", "/ratbox"] {
            for port in ["", ":8443", ":65535"] {
                let value = "https://" + host + port + prefix
                let endpoint = try RatboxEndpoint(value)
                let authority = host + port.replacingOccurrences(of: ":", with: "%3A")
                XCTAssertEqual(
                    endpoint.audience, "did:web:" + authority + (prefix.isEmpty ? "" : ":ratbox") + "#ratbox")
                for digit in 1...9 {
                    let ref = "rb_" + String(repeating: String(digit), count: 32) + "@\(digit)"
                    XCTAssertEqual(try endpoint.link(for: ref), value + "/v1/files/" + ref)
                    for bad in [
                        ref + "?key", ref + "#token", ref + "/..", ref + "\n", "../" + ref,
                        String(ref.dropLast()) + "0",
                    ] {
                        XCTAssertThrowsError(try endpoint.link(for: bad))
                    }
                }
            }
        }
        for bad in [
            "http://" + host, "https://example.invalid", "https://" + suffix, "https://storage." + suffix,
            "https://" + host + ".example.invalid", "https://user@" + host, "https://" + host + ":443",
            "https://" + host + ":99999", "https://single-label", base + "/", base + "/..", base + "#file",
            base + "?x=1", "https://a.." + suffix, "https://-a.b." + suffix, "https://" + host + "/%72atbox",
        ] {
            XCTAssertThrowsError(try RatboxEndpoint(bad), bad)
        }
    }

    func testShareLinkStringIsSavedAsTextInsteadOfAnArchivedObject() async throws {
        let sample = "Hello from Ratbox!"
        let selection = NSExtensionItem()
        selection.attachments = [NSItemProvider(item: sample as NSString, typeIdentifier: UTType.plainText.identifier)]
        let staging = try RatboxStaging()
        let files = try await RatboxSelection.prepare([selection], staging: staging) { _, _ in }
        let file = try XCTUnwrap(files.first)
        XCTAssertEqual(file.bytes, 18)
        XCTAssertEqual(try Data(contentsOf: file.url), Data(sample.utf8))
    }

    func testShareLinkPlainTextAsData() async throws {
        // A SwiftUI ShareLink can offer public.plain-text without a loadable NSString.
        let text = Data("Hello from Ratbox! 🐀".utf8)
        let provider = NSItemProvider()
        provider.registerDataRepresentation(forTypeIdentifier: UTType.plainText.identifier, visibility: .all) { reply in
            reply(text, nil)
            return nil
        }
        let selection = NSExtensionItem()
        selection.attachments = [provider]
        let staging = try RatboxStaging()
        let files = try await RatboxSelection.prepare([selection], staging: staging) { _, _ in }
        let file = try XCTUnwrap(files.first)
        XCTAssertEqual(file.name, "Text.txt")
        XCTAssertEqual(file.mediaType, "text/plain")
        XCTAssertEqual(try Data(contentsOf: file.url), text)
    }

    func testMixedSelectionCopiesEphemeralFilesAndNeverFetchesAWebLink() async throws {
        let staging = try RatboxStaging()
        let sources = try RatboxStaging()
        let pdf = sources.directory.appendingPathComponent("Print.pdf")
        let content = Data("%PDF-1.7\n".utf8)
        try content.write(to: pdf)
        let data = Data((0...255).map { UInt8($0) })
        let binary = sources.directory.appendingPathComponent("odd.unknown-binary")
        try data.write(to: binary)
        let page = try XCTUnwrap(URL(string: "https://page.example.invalid/post?item=2#header"))
        let selection = NSExtensionItem()
        let provider = NSItemProvider()
        provider.suggestedName = "Print.pdf"
        provider.registerFileRepresentation(forTypeIdentifier: UTType.pdf.identifier, fileOptions: [], visibility: .all)
        { complete in
            complete(pdf, false, nil)
            return nil
        }
        selection.attachments = [
            provider, NSItemProvider(object: binary as NSURL), NSItemProvider(object: page as NSURL),
            NSItemProvider(object: "a note 🐀" as NSString),
        ]
        let files = try await RatboxSelection.prepare([selection], staging: staging) { _, _ in }
        try FileManager.default.removeItem(at: pdf)
        try FileManager.default.removeItem(at: binary)
        XCTAssertEqual(files.map(\.name), ["Print.pdf", "odd.unknown-binary", "Link.txt", "Text.txt"])
        XCTAssertEqual(
            files.map(\.mediaType), ["application/pdf", "application/octet-stream", "text/plain", "text/plain"])
        XCTAssertEqual(
            try files.map { try Data(contentsOf: $0.url) },
            [content, data, Data(page.absoluteString.utf8), Data("a note 🐀".utf8)])
        let rejected = NSExtensionItem()
        rejected.attachments = [NSItemProvider(object: sources.directory as NSURL)]
        do {
            _ = try await RatboxSelection.prepare([rejected], staging: staging) { _, _ in }
            XCTFail("A directory is not a file")
        } catch { XCTAssertEqual(error as? RatboxIssue, .unsupported) }
    }

    func testBatchResumesWithoutReplayingAcceptedPartsOrOverwritingClipboardOnFailure() async throws {
        let storage = try RatboxStaging()
        let files = try ["", String(repeating: "a", count: 8 * 1024 * 1024 + 11), "third"].map {
            try storage.text($0, name: "same.txt")
        }
        let batch = RatboxBatch(files: files)
        let identity = newSigner()
        let server = UploadModel(signer: identity)
        let uploader = RatboxUploader(endpoint: try RatboxEndpoint(base), identity: identity, send: server.request)
        var clipboard = ["unchanged"]
        for _ in 0..<2 {
            do {
                try await batch.save(using: uploader, progress: { _, _ in }, copy: { clipboard.append($0) })
                XCTFail("Expected interrupted transfer")
            } catch { XCTAssertEqual(error as? RatboxIssue, .offline) }
            XCTAssertEqual(clipboard, ["unchanged"])
            XCTAssertEqual(batch.links.count, 1)
        }
        try await batch.save(using: uploader, progress: { _, _ in }, copy: { clipboard.append($0) })
        XCTAssertEqual(Set(batch.links).count, 3)
        XCTAssertEqual(clipboard, ["unchanged", batch.links.joined(separator: "\n")])
        let records = await server.records
        XCTAssertEqual(records.count, files.count)
        for (i, file) in files.enumerated() {
            let record = try XCTUnwrap(records.values.first { $0.intent["requestId"] == .string(file.id.uuidString) })
            let ref = try XCTUnwrap(record.saved).required("ref").text
            XCTAssertEqual(batch.links[i], base + "/v1/files/" + ref)
        }
    }

    func testRefusesMismatchedReceiptsAndInvalidTicketsOrStatusBeforeCopying() async throws {
        let storage = try RatboxStaging()
        let file = try storage.text("fixture", name: "note.txt")
        let identity = newSigner()
        var receipt = try file.intent.object()
        receipt["actor"] = .string(identity.did)
        receipt["ref"] = .string("rb_" + String(repeating: "a", count: 32) + "@1")
        let ticket: [String: Value] = [
            "ticket": .string(String(repeating: "a", count: 64)),
            "complete": .bool(true), "parts": .array([]), "saved": .map(receipt),
        ]
        var cases: [(Int, Value, RatboxIssue)] = [
            (401, .null, .authorization), (403, .null, .authorization),
            (307, .null, .unavailable), (503, .null, .unavailable),
            (200, .map(ticket.merging(["ticket": .string("../bad")]) { _, v in v }), .integrity),
        ]
        for key in ["name", "bytes", "sha256", "mediaType", "space", "from", "actor", "ref"] {
            let changed = receipt.merging([key: .string("wrong")]) { _, value in value }
            cases.append((200, .map(ticket.merging(["saved": .map(changed)]) { _, v in v }), .integrity))
        }
        for (status, response, error) in cases {
            let uploader = RatboxUploader(endpoint: try RatboxEndpoint(base), identity: identity) { _ in
                (status, try response.jsonData())
            }
            let batch = RatboxBatch(files: [file])
            do {
                try await batch.save(using: uploader, progress: { _, _ in }, copy: { _ in XCTFail("Unexpected copy") })
                XCTFail("Accepted invalid response")
            } catch let issue as RatboxIssue { XCTAssertEqual(issue, error) }
            XCTAssertTrue(batch.links.isEmpty)
        }
    }

    func testDismissalDuringPublicationLeavesPasteboardAlone() async throws {
        let storage = try RatboxStaging()
        let batch = RatboxBatch(files: [try storage.text("cancel test", name: "notes.md")])
        let identity = newSigner()
        let server = UploadModel(signer: identity)
        let uploader = RatboxUploader(endpoint: try RatboxEndpoint(base), identity: identity) { request in
            let saved = try await server.request(request)
            if request.url?.lastPathComponent == "finish" { withUnsafeCurrentTask { $0?.cancel() } }
            return saved
        }
        let attempt = Task {
            try await batch.save(
                using: uploader, progress: { _, _ in }, copy: { _ in XCTFail("Copied after cancellation") })
        }
        do {
            try await attempt.value
            XCTFail("Expected cancellation")
        } catch is CancellationError {}
        XCTAssertTrue(batch.links.isEmpty)
        let records = await server.records
        XCTAssertEqual(records.values.filter { $0.saved != nil }.count, 1)
    }
}

extension Value {
    fileprivate var text: String {
        get throws {
            guard case .string(let value) = self else { throw RatboxIssue.integrity }
            return value
        }
    }

    fileprivate var number: Int64 {
        get throws {
            guard case .int(let value) = self else { throw RatboxIssue.integrity }
            return value
        }
    }

    fileprivate func required(_ key: String) throws -> Value { try XCTUnwrap(self[key]) }

    fileprivate func object() throws -> [String: Value] {
        guard case .map(let fields) = self else { throw RatboxIssue.integrity }
        return fields
    }
}

extension Data {
    fileprivate init(base64url: String) throws {
        let s = base64url.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        self = try XCTUnwrap(Data(base64Encoded: s + String(repeating: "=", count: (4 - s.count % 4) % 4)))
    }
}
