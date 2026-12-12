import Foundation
import UniformTypeIdentifiers

// Provider file URLs expire when the completion block returns. Take a protected copy there,
// then hash and transfer our own file. Never form a local path from a suggested name.
final class RatboxStaging: Sendable {
    let directory: URL

    init() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            "ratbox-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(
            at: directory, withIntermediateDirectories: false,
            attributes: [.protectionKey: FileProtectionType.complete])
    }

    deinit { try? FileManager.default.removeItem(at: directory) }

    func copy(_ source: URL, suggested: String?, type: UTType?) throws -> RatboxFile {
        let access = source.startAccessingSecurityScopedResource()
        defer { if access { source.stopAccessingSecurityScopedResource() } }
        let values = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard source.isFileURL, values.isRegularFile == true, values.isSymbolicLink != true else {
            throw RatboxIssue.unsupported
        }
        guard (values.fileSize ?? 0) <= 10_000 * RatboxFile.partSize else { throw RatboxIssue.tooLarge }
        let local = directory.appendingPathComponent(UUID().uuidString)
        do {
            try FileManager.default.copyItem(at: source, to: local)
            try FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.complete], ofItemAtPath: local.path)
            let fileType = UTType(filenameExtension: source.pathExtension)
            let specific = type?.preferredMIMEType == nil || type == .data ? fileType : type
            var name = suggested.flatMap { $0.isEmpty ? nil : $0 } ?? source.lastPathComponent
            if (name as NSString).pathExtension.isEmpty, let ext = specific?.preferredFilenameExtension {
                name += "." + ext
            }
            let mime =
                specific?.preferredMIMEType
                ?? UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType
            return try RatboxFile(url: local, name: name, mediaType: mime?.lowercased() ?? "application/octet-stream")
        } catch {
            try? FileManager.default.removeItem(at: local)
            throw error
        }
    }

    func text(_ text: String, name: String) throws -> RatboxFile {
        let local = directory.appendingPathComponent(UUID().uuidString)
        try Data(text.utf8).write(to: local, options: [.atomic, .completeFileProtection])
        return try RatboxFile(url: local, name: name, mediaType: "text/plain")
    }
}

@MainActor
enum RatboxSelection {
    static func prepare(
        _ items: [NSExtensionItem], staging: RatboxStaging,
        progress: (Int, Int) -> Void
    ) async throws -> [RatboxFile] {
        let total = items.reduce(0) { $0 + max(1, $1.attachments?.count ?? 0) }
        guard total > 0 else { throw RatboxIssue.unsupported }
        var files = [RatboxFile]()
        for item in items {
            let attachments = item.attachments ?? []
            if attachments.isEmpty {
                guard let text = item.attributedContentText?.string, !text.isEmpty else {
                    throw RatboxIssue.unsupported
                }
                files.append(try staging.text(text, name: "Text.txt"))
            }
            for attachment in attachments {
                try Task.checkCancellation()
                progress(files.count + 1, total)
                files.append(try await load(attachment, staging: staging))
            }
        }
        return files
    }

    private static func load(_ provider: NSItemProvider, staging: RatboxStaging) async throws -> RatboxFile {
        let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        let name = provider.suggestedName
        if types.contains(.fileURL) {
            return try await url(provider, staging: staging, fileOnly: true)
        }
        let specific = types.first {
            $0.conforms(to: .data) && !$0.conforms(to: .url) && !$0.conforms(to: .plainText) && $0 != .data
        }
        if let specific {
            return try await file(provider, type: specific, suggested: name, staging: staging)
        }
        if types.contains(where: { $0.conforms(to: .url) }) {
            return try await url(provider, staging: staging, fileOnly: false)
        }
        // For SwiftUI ShareLink(String), iOS can vend an archived NSString as the file
        // representation. Ask the provider for its original value before making a file.
        if name == nil, types.contains(.plainText) {
            return try await withCheckedThrowingContinuation { cont in
                provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
                    cont.resume(
                        with: Result {
                            if let value = item as? String, !value.isEmpty {
                                return try staging.text(value, name: "Text.txt")
                            }
                            if let bytes = item as? Data, !bytes.isEmpty,
                                let value = String(data: bytes, encoding: .utf8)
                            {
                                return try staging.text(value, name: "Text.txt")
                            }
                            throw RatboxIssue.unsupported
                        })
                }
            }
        }
        if name == nil, provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
            provider.canLoadObject(ofClass: NSString.self)
        {
            return try await withCheckedThrowingContinuation { cont in
                provider.loadObject(ofClass: NSString.self) { object, _ in
                    cont.resume(
                        with: Result {
                            guard let value = object as? String, !value.isEmpty else { throw RatboxIssue.unsupported }
                            return try staging.text(value, name: "Text.txt")
                        })
                }
            }
        }
        guard let type = types.first(where: { $0.conforms(to: .data) }) else { throw RatboxIssue.unsupported }
        return try await file(provider, type: type, suggested: name, staging: staging)
    }

    private static func url(_ provider: NSItemProvider, staging: RatboxStaging, fileOnly: Bool) async throws
        -> RatboxFile
    {
        try await withCheckedThrowingContinuation { cont in
            provider.loadObject(ofClass: NSURL.self) { object, _ in
                cont.resume(
                    with: Result {
                        guard let url = object as? URL else { throw RatboxIssue.unsupported }
                        if url.isFileURL { return try staging.copy(url, suggested: nil, type: nil) }
                        guard !fileOnly, ["http", "https"].contains(url.scheme?.lowercased()), url.host != nil,
                            url.user == nil, url.password == nil
                        else { throw RatboxIssue.unsupported }
                        return try staging.text(url.absoluteString, name: "Link.txt")
                    })
            }
        }
    }

    private static func file(_ provider: NSItemProvider, type: UTType, suggested: String?, staging: RatboxStaging)
        async throws -> RatboxFile
    {
        try await withCheckedThrowingContinuation { cont in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                cont.resume(
                    with: Result {
                        guard let url else { throw RatboxIssue.unsupported }
                        return try staging.copy(url, suggested: suggested, type: type)
                    })
            }
        }
    }
}
