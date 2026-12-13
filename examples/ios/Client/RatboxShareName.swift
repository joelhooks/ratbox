import Foundation
import UniformTypeIdentifiers

// Only generated filenames use the note or page title. A URL from Files keeps its
// original name, even when that happens to be a share sheet placeholder.
struct RatboxShareName: Sendable {
    let suggested: String?
    let title: String?
    let caption: String?

    init(suggested: String?, title: String?, caption: String? = nil) {
        self.suggested = suggested
        self.title = title
        self.caption = caption
    }

    private static let placeholders: Set<String> = [
        "attachment", "document", "file", "image", "link", "new note", "note", "notes",
        "pasted text", "plain text", "shared text", "text", "untitled", "url", "web link",
    ]

    static func heading(_ source: String?) -> String? {
        guard let source else { return nil }
        // Inspect only a short prefix. Never turn a private URL path or query into searchable metadata.
        for line in source.prefix(2048).split(whereSeparator: \.isNewline) {
            let cleaned = String(line)
                .replacing(/(?i)https?:\/\/\S+/) { match in URL(string: String(match.output))?.host ?? "" }
                .replacing(/[\p{Cc}\u{200B}\u{202A}-\u{202E}\u{2066}-\u{2069}\u{FEFF}\u{FFFC}]/, with: " ")
                .replacing(/^\s*(?:[-*•+]\s+)?\[[ xX]\]\s*/, with: "")
                .replacing(/[\/\\:|<>]+/, with: " - ")
                .replacing(/\s+/, with: " ")
                .replacing(/(?i)(?:\.(?:txt|rtf|rtfd|webloc))+\s*$/, with: "")
            // Truncate on a character boundary, including composed emoji, and leave room for the suffix.
            var stem = ""
            for character in cleaned.prefix(64) {
                guard stem.utf8.count + character.utf8.count <= 200 else { break }
                stem.append(character)
            }
            if stem.isEmpty && !cleaned.isEmpty { return nil }
            if stem.count < cleaned.count, let lastSpace = stem.lastIndex(of: " "),
                stem[..<lastSpace].count >= 32
            {
                stem = String(stem[..<lastSpace])
            }
            stem = stem.trimmingCharacters(in: CharacterSet(charactersIn: " .-_•*#»!?\""))
            guard !stem.isEmpty, !placeholders.contains(stem.lowercased()), UUID(uuidString: stem) == nil else {
                continue
            }
            return stem
        }
        return nil
    }

    // A note and a separate text attachment can arrive in one extension item.
    // The note's title belongs to its body, not to every file in the share.
    private func title(for content: String) -> String? {
        if let caption, !caption.isEmpty, caption != content { return nil }
        return Self.heading(title)
    }

    private var attachmentTitle: String? {
        Self.heading(title) ?? Self.heading(caption)
    }

    func text(_ content: String) -> String {
        // Text-based documents supplied as data can have a meaningful suffix, e.g. Markdown.
        if let suggested, suggested.utf8.count <= 255, !suggested.contains("/"), !suggested.contains("\\"),
            !suggested.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }),
            let type = UTType(filenameExtension: (suggested as NSString).pathExtension),
            type.conforms(to: .text), ![UTType.plainText, .rtf, .rtfd, .flatRTFD].contains(type)
        {
            return suggested
        }
        let name = suggested == content ? nil : Self.heading(suggested)
        return (name ?? title(for: content) ?? Self.heading(content) ?? Self.dated("Note")) + ".txt"
    }

    // Item providers also vend temporary files called Text.txt or <UUID>.txt.
    // Inspect a small prefix of our protected copy, preserving every source byte.
    func representation(_ original: String, type: UTType?, local: URL) -> String {
        let name = suggested ?? original
        let base = (name as NSString).deletingPathExtension
        guard Self.heading(base) == nil else { return name }
        if type == .text || type?.conforms(to: .plainText) == true {
            guard let handle = try? FileHandle(forReadingFrom: local) else { return name }
            defer { try? handle.close() }
            guard let bytes = try? handle.read(upToCount: 4096) else { return name }
            let isUTF16 = bytes.starts(with: [255, 254]) || bytes.starts(with: [254, 255])
            let content = isUTF16 ? String(data: bytes, encoding: .utf16) : String(decoding: bytes, as: UTF8.self)
            return text(content ?? "")
        }
        if let ext = type?.preferredFilenameExtension {
            let heading = attachmentTitle ?? Self.dated(type?.conforms(to: .image) == true ? "Image" : "File")
            return heading.lowercased().hasSuffix("." + ext) ? heading : heading + "." + ext
        }
        return name
    }

    func link(_ url: URL) -> String {
        let pageTitle = title(for: url.absoluteString) ?? Self.heading(suggested)
        return (pageTitle ?? Self.heading(url.host) ?? Self.dated("Link")) + ".txt"
    }

    func image() -> String {
        let original = suggested.map { ($0 as NSString).deletingPathExtension }
        return (Self.heading(original) ?? attachmentTitle ?? Self.dated("Image")) + ".png"
    }

    private static func dated(_ kind: String) -> String {
        let stamp = Date.now.formatted(
            .iso8601.year().month().day().time(includingFractionalSeconds: false).timeSeparator(.omitted))
        return kind + " " + stamp
    }
}
