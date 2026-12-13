import CryptoKit
import Foundation

enum RatboxIssue: Error, Equatable, LocalizedError {
    case configuration, identity, authorization, offline, unavailable, unsupported, storage, tooLarge, integrity, conflict

    var errorDescription: String? {
        switch self {
        case .configuration: "This build needs a private Ratbox Tailscale address."
        #if targetEnvironment(simulator)
            case .identity:
                "Use a real iPhone to save. The simulator can preview the card but has no Secure Enclave signing key."
        #else
            case .identity: "Unlock your iPhone to use its Ratbox signing key."
        #endif
        case .authorization:
            "This iPhone needs write access. Give the Ratbox operator your public identity, then retry."
        case .offline: "Can’t reach Ratbox. Check Tailscale and your connection, then retry."
        case .unavailable: "Ratbox couldn’t finish saving. Retry to resume."
        case .unsupported:
            "No readable content came through. In Notes, choose Send Copy or share selected text. You can also paste copied text here to preview it."
        case .storage: "Couldn’t prepare a local copy. Check the available space on your iPhone and retry."
        case .tooLarge: "A file exceeds the 78.125 GiB Ratbox limit."
        case .integrity: "The receipt didn’t match the file. No link copied."
        case .conflict: "The upload changed. Close this sheet and share the original again."
        }
    }
}

struct RatboxEndpoint: Sendable {
    let base: String
    let audience: String

    init(_ value: String) throws {
        guard let url = URLComponents(string: value), url.scheme == "https",
            let host = url.host, host.utf8.count <= 253,
            host.wholeMatch(of: /(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net/) != nil,
            url.path.isEmpty || url.path == "/ratbox"
        else { throw RatboxIssue.configuration }
        let port = url.port.map { ":\($0)" } ?? ""
        guard url.port.map({ (1...65535).contains($0) && $0 != 443 }) ?? true,
            value == "https://" + host + port + url.path
        else { throw RatboxIssue.configuration }
        base = value
        audience =
            "did:web:" + host + port.replacingOccurrences(of: ":", with: "%3A")
            + (url.path.isEmpty ? "" : ":ratbox") + "#ratbox"
    }

    func link(for ref: String) throws -> String {
        guard ref.wholeMatch(of: /rb_[a-z0-9]{32}@[1-9][0-9]{0,12}/) != nil else { throw RatboxIssue.integrity }
        return base + "/v1/files/" + ref
    }
}

struct RatboxFile: Sendable, Identifiable {
    let id: UUID
    let url: URL
    let name: String
    let mediaType: String
    let bytes: Int
    let sha256: String

    static let partSize = 8 * 1024 * 1024

    init(url: URL, name: String, mediaType: String) throws {
        guard url.isFileURL, try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true,
            !name.isEmpty, name != ".", name != "..", name.unicodeScalars.count <= 255,
            !name.contains("/"), !name.contains("\\"),
            !name.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }),
            mediaType.wholeMatch(of: /[a-z0-9][-a-z0-9.+_]{0,80}\/[a-z0-9][-a-z0-9.+_]{0,80}/) != nil
        else { throw RatboxIssue.unsupported }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        guard try file.seekToEnd() <= Self.partSize * 10_000 else { throw RatboxIssue.tooLarge }
        try file.seek(toOffset: 0)
        var hasher = SHA256()
        var count = 0
        while let chunk = try file.read(upToCount: 256 * 1024), !chunk.isEmpty {
            try Task.checkCancellation()
            count += chunk.count
            guard count <= Self.partSize * 10_000 else { throw RatboxIssue.tooLarge }
            hasher.update(data: chunk)
        }
        self.id = UUID()
        self.url = url
        self.name = name
        self.mediaType = mediaType
        self.bytes = count
        self.sha256 = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    var partCount: Int { max(1, (bytes + Self.partSize - 1) / Self.partSize) }

    func part(_ n: Int) throws -> Data {
        guard (1...partCount).contains(n) else { throw RatboxIssue.integrity }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        let start = (n - 1) * Self.partSize
        let length = min(Self.partSize, bytes - start)
        try file.seek(toOffset: UInt64(start))
        if length == 0 { return Data() }
        guard let data = try file.read(upToCount: length), data.count == length else { throw RatboxIssue.conflict }
        return data
    }

    var intent: Value {
        .map([
            "name": .string(name), "bytes": .int(Int64(bytes)), "sha256": .string(sha256),
            "mediaType": .string(mediaType), "requestId": .string(id.uuidString),
            "space": .string("shared"), "from": .array([]), "replace": .null,
        ])
    }
}

struct RatboxUploader: Sendable {
    enum Operation: String { case reserve, part, finish }
    typealias Send = @Sendable (URLRequest) async throws -> (Int, Data)
    let endpoint: RatboxEndpoint
    let identity: RatboxSigner
    var send: Send = RatboxHTTP.send

    private func request(_ operation: Operation, _ suffix: String = "", body: Data? = nil) async throws -> Value {
        try Task.checkCancellation()
        guard let url = URL(string: endpoint.base + "/v1/uploads" + suffix) else { throw RatboxIssue.configuration }
        var request = URLRequest(url: url)
        request.httpMethod = operation == .part ? "PUT" : "POST"
        let jwt = try identity.token(audience: endpoint.audience, operation: operation)
        request.setValue("Bearer " + jwt, forHTTPHeaderField: "Authorization")
        request.setValue(
            operation == .part ? "application/octet-stream" : "application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let (status, data) = try await send(request)
        try Task.checkCancellation()
        switch status {
        case 401, 403: throw RatboxIssue.authorization
        case 409: throw RatboxIssue.conflict
        case 413: throw RatboxIssue.tooLarge
        case 422: throw RatboxIssue.integrity
        case 200:
            guard let value = try? Value.json(data) else { throw RatboxIssue.integrity }
            return value
        default: throw RatboxIssue.unavailable
        }
    }

    func put(_ file: RatboxFile, progress: @Sendable (Int) async -> Void) async throws -> String {
        let intent = file.intent
        let ticket = try await request(.reserve, body: intent.jsonData())
        guard case .string(let key) = ticket["ticket"], key.wholeMatch(of: /[0-9a-f]{64}/) != nil,
            case .bool(let complete) = ticket["complete"], case .array(let parts) = ticket["parts"],
            let saved = ticket["saved"], complete || saved == .null
        else { throw RatboxIssue.integrity }
        if !complete {
            var existing = Set<Int>()
            for value in parts {
                guard case .int(let part) = value, (1...file.partCount).contains(Int(part)),
                    existing.insert(Int(part)).inserted
                else { throw RatboxIssue.integrity }
            }
            for n in 1...file.partCount {
                try Task.checkCancellation()
                if !existing.contains(n) {
                    let result = try await request(.part, "/\(key)/parts/\(n)", body: file.part(n))
                    guard result["part"] == .int(Int64(n)) else { throw RatboxIssue.integrity }
                }
                await progress(min(n * RatboxFile.partSize, file.bytes))
            }
        }
        let receipt = saved == .null ? try await request(.finish, "/\(key)/finish") : saved
        guard case .string(let ref) = receipt["ref"], ref.hasSuffix("@1"),
            receipt["actor"] == .string(identity.did),
            ["name", "bytes", "sha256", "mediaType", "space", "from"].allSatisfy({ receipt[$0] == intent[$0] })
        else { throw RatboxIssue.integrity }
        return try endpoint.link(for: ref)
    }
}

private final class RatboxHTTP: NSObject, URLSessionTaskDelegate {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 45
        return URLSession(configuration: config, delegate: RatboxHTTP(), delegateQueue: nil)
    }()

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    static func send(_ request: URLRequest) async throws -> (Int, Data) {
        do {
            let (stream, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse, http.url == request.url else { throw RatboxIssue.integrity }
            var body = Data()
            for try await byte in stream {
                guard body.count < 64 * 1024 else { throw RatboxIssue.integrity }
                body.append(byte)
            }
            return (http.statusCode, body)
        } catch let error as RatboxIssue { throw error } catch { throw RatboxIssue.offline }
    }
}
