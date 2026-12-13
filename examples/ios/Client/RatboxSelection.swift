import CryptoKit
import UIKit
import UniformTypeIdentifiers

// Provider URLs expire as soon as the completion block returns. Take a protected copy
// inside it. Display names supplied by the sender never become local paths.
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

    private func displayName(_ proposed: String?, fallback: String, type: UTType?) -> String {
        // Notes can suggest a whole paragraph. Never put the body in the file list.
        var name = (proposed ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty || name == "." || name == ".." || name.unicodeScalars.count > 255
            || name.unicodeScalars.contains(where: { $0.properties.generalCategory == .control })
        {
            name = fallback
        }
        name = name.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: "\\", with: "-")
        if (name as NSString).pathExtension.isEmpty, let ext = type?.preferredFilenameExtension {
            let suffix = "." + ext
            if name.unicodeScalars.count + suffix.unicodeScalars.count <= 255 {
                name += suffix
            } else {
                name = (fallback as NSString).pathExtension.isEmpty ? fallback + suffix : fallback
            }
        }
        return name
    }

    func copy(_ source: URL, context: RatboxShareName? = nil, type: UTType? = nil) throws -> RatboxFile {
        guard source.isFileURL else { throw RatboxIssue.unsupported }
        let access = source.startAccessingSecurityScopedResource()
        defer { if access { source.stopAccessingSecurityScopedResource() } }
        let values = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else { throw RatboxIssue.unsupported }
        guard (values.fileSize ?? 0) <= 10_000 * RatboxFile.partSize else { throw RatboxIssue.tooLarge }
        let local = directory.appendingPathComponent(UUID().uuidString)
        do {
            try FileManager.default.copyItem(at: source, to: local)
            try FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.complete], ofItemAtPath: local.path)
            let fileType = UTType(filenameExtension: source.pathExtension)
            let specific = type?.preferredMIMEType == nil || type == .data ? fileType : type
            let proposed = context?.representation(source.lastPathComponent, type: specific ?? type, local: local)
            let name = displayName(proposed ?? source.lastPathComponent, fallback: "File", type: specific)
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
        try write(Data(text.utf8), name: name, type: .plainText)
    }

    func write(_ bytes: Data, name: String, type: UTType) throws -> RatboxFile {
        let local = directory.appendingPathComponent(UUID().uuidString)
        try bytes.write(to: local, options: [.atomic, .completeFileProtection])
        let display = displayName(name, fallback: "File", type: type)
        return try RatboxFile(
            url: local, name: display, mediaType: type.preferredMIMEType ?? "application/octet-stream")
    }
}

@MainActor
struct RatboxSelection {
    let files: [RatboxFile]
    let skipped: Int

    static func prepare(
        _ items: [NSExtensionItem], staging: RatboxStaging,
        progress: (Int, Int) -> Void
    ) async throws -> Self {
        let total = items.reduce(0) { $0 + max(1, $1.attachments?.count ?? 0) }
        var files = [RatboxFile]()
        var skipped = 0
        var index = 0
        for item in items {
            try Task.checkCancellation()
            let attachments = item.attachments ?? []
            let title = item.attributedTitle?.string
            let caption = item.attributedContentText?.string
            var readable = [RatboxFile]()
            for provider in attachments {
                index += 1
                progress(index, total)
                try Task.checkCancellation()
                let context = RatboxShareName(suggested: provider.suggestedName, title: title, caption: caption)
                if let file = try await load(provider, context: context, staging: staging) {
                    readable.append(file)
                } else {
                    skipped += 1
                }
            }
            // A body can be the only readable content, a caption on a separate
            // document, or an exact duplicate of a text provider.
            if let body = caption, !body.isEmpty {
                let bytes = Data(body.utf8)
                let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
                if !readable.contains(where: { $0.sha256 == hash && $0.mediaType == "text/plain" }) {
                    let name = RatboxShareName(suggested: nil, title: title).text(body)
                    files.append(try staging.write(bytes, name: name, type: .plainText))
                }
            } else if attachments.isEmpty {
                skipped += 1
            }
            if attachments.isEmpty {
                index += 1
                progress(index, total)
            }
            files.append(contentsOf: readable)
        }
        try Task.checkCancellation()
        guard !files.isEmpty else { throw RatboxIssue.unsupported }
        return Self(files: files, skipped: skipped)
    }

    // A provider advertises alternatives for ONE item. Try another representation
    // only when the sender cannot supply this one. Never retry a size or storage error.
    private static func attempt(_ read: () async throws -> RatboxFile) async throws -> RatboxFile? {
        try Task.checkCancellation()
        do {
            let file = try await read()
            try Task.checkCancellation()
            return file
        } catch RatboxIssue.unsupported {
            return nil
        } catch let error as CocoaError
            where [.fileReadNoSuchFile, .fileReadNoPermission, .fileReadUnknown].contains(error.code)
        {
            return nil
        }
    }

    private static func load(_ provider: NSItemProvider, context: RatboxShareName, staging: RatboxStaging) async throws
        -> RatboxFile?
    {
        let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        if types.contains(.fileURL),
            let file = try await attempt({
                try await url(provider, staging: staging, link: nil)
            })
        {
            return file
        }

        let plain = types.filter { $0.conforms(to: .plainText) || $0 == .text }
        let rich = types.filter { $0 == .rtf || $0 == .rtfd || $0 == .flatRTFD }
        let documents = types.filter {
            $0.conforms(to: .data) && !$0.conforms(to: .url) && !plain.contains($0)
        }
        // Prefer an actual named document (including RTF/HTML) or original media.
        // For a note offered in multiple forms, favor its searchable text over a package.
        let named = context.suggested.flatMap { UTType(filenameExtension: ($0 as NSString).pathExtension) }
        let originals = documents.filter { type in
            guard type != .data, type != .image, !rich.contains(type) else { return false }
            if type == named || type.conforms(to: .image) || type.conforms(to: .audiovisualContent) || type == .pdf {
                return true
            }
            return plain.isEmpty && rich.isEmpty && !types.contains(.url)
        }
        for type in originals {
            if let file = try await attempt({
                try await file(provider, type: type, context: context, staging: staging)
            }) {
                return file
            }
        }

        if !types.contains(.fileURL), types.contains(where: { $0.conforms(to: .url) }),
            let link = try await attempt({ try await url(provider, staging: staging, link: context) })
        {
            return link
        }
        let namedRich = rich.filter { $0 == named }
        for type in namedRich + plain + rich.filter({ $0 != named }) {
            if let note = try await attempt({
                try await text(
                    provider, type: type, context: context, document: namedRich.contains(type), staging: staging)
            }) {
                return note
            }
        }
        if !plain.isEmpty || !rich.isEmpty,
            let note = try await attempt({
                try await textObject(provider, rich: !rich.isEmpty, context: context, staging: staging)
            })
        {
            return note
        }
        // Some apps only offer a generic UIImage. Its file representation can be
        // a keyed archive. Encode a real image only if no original format worked.
        if types.contains(.image),
            let image = try await attempt({
                try await image(provider, context: context, staging: staging)
            })
        {
            return image
        }
        for type in documents where !originals.contains(type) {
            if let file = try await attempt({
                try await file(provider, type: type, context: context, staging: staging)
            }) {
                return file
            }
        }
        return nil
    }

    // Across an app boundary the file representation of a string can be a keyed
    // archive. Read the original value, never a serialized object disguised as .txt.
    private static func text(
        _ provider: NSItemProvider, type: UTType, context: RatboxShareName, document: Bool, staging: RatboxStaging
    ) async throws -> RatboxFile {
        try await withCheckedThrowingContinuation { cont in
            provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { item, _ in
                cont.resume(
                    with: Result {
                        if let url = item as? URL, url.isFileURL {
                            return try staging.copy(url, context: context, type: type)
                        }
                        let value: String?
                        if let attributed = item as? NSAttributedString {
                            value = attributed.string
                        } else if document, let bytes = item as? Data, let suggested = context.suggested {
                            return try staging.write(bytes, name: suggested, type: type)
                        } else if let bytes = item as? Data, type == .text || type.conforms(to: .plainText) {
                            if bytes.starts(with: [255, 254]) || bytes.starts(with: [254, 255]) {
                                value = String(data: bytes, encoding: .utf16)
                            } else {
                                value = String(
                                    data: bytes, encoding: type == .utf16PlainText ? .utf16LittleEndian : .utf8)
                            }
                        } else {
                            value = item as? String
                        }
                        guard let value, !value.isEmpty else { throw RatboxIssue.unsupported }
                        return try staging.text(value, name: context.text(value))
                    })
            }
        }
    }

    private static func textObject(
        _ provider: NSItemProvider, rich: Bool, context: RatboxShareName, staging: RatboxStaging
    )
        async throws -> RatboxFile
    {
        let value: String? = await withCheckedContinuation { cont in
            if rich && provider.canLoadObject(ofClass: NSAttributedString.self) {
                provider.loadObject(ofClass: NSAttributedString.self) { object, _ in
                    cont.resume(returning: (object as? NSAttributedString)?.string)
                }
            } else if provider.canLoadObject(ofClass: NSString.self) {
                provider.loadObject(ofClass: NSString.self) { object, _ in
                    cont.resume(returning: object as? String)
                }
            } else {
                cont.resume(returning: nil)
            }
        }
        guard let value, !value.isEmpty else { throw RatboxIssue.unsupported }
        return try staging.text(value, name: context.text(value))
    }

    private static func image(_ provider: NSItemProvider, context: RatboxShareName, staging: RatboxStaging) async throws
        -> RatboxFile
    {
        try await withCheckedThrowingContinuation { cont in
            provider.loadItem(forTypeIdentifier: UTType.image.identifier, options: nil) { item, _ in
                cont.resume(
                    with: Result {
                        if let url = item as? URL, url.isFileURL {
                            return try staging.copy(url, context: context, type: .image)
                        }
                        guard let image = item as? UIImage, let bytes = image.pngData() else {
                            throw RatboxIssue.unsupported
                        }
                        return try staging.write(bytes, name: context.image(), type: .png)
                    })
            }
        }
    }

    private static func url(_ provider: NSItemProvider, staging: RatboxStaging, link: RatboxShareName?) async throws
        -> RatboxFile
    {
        try await withCheckedThrowingContinuation { cont in
            provider.loadObject(ofClass: NSURL.self) { object, _ in
                cont.resume(
                    with: Result {
                        guard let url = object as? URL else { throw RatboxIssue.unsupported }
                        if url.isFileURL { return try staging.copy(url) }
                        guard let link, ["http", "https"].contains(url.scheme?.lowercased()), url.host != nil,
                            url.user == nil, url.password == nil
                        else { throw RatboxIssue.unsupported }
                        return try staging.text(url.absoluteString, name: link.link(url))
                    })
            }
        }
    }

    private static func file(_ provider: NSItemProvider, type: UTType, context: RatboxShareName, staging: RatboxStaging)
        async throws -> RatboxFile
    {
        try await withCheckedThrowingContinuation { cont in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                cont.resume(
                    with: Result {
                        guard let url else { throw RatboxIssue.unsupported }
                        return try staging.copy(url, context: context, type: type)
                    })
            }
        }
    }
}
