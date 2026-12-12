import Foundation

@MainActor
final class RatboxBatch {
    let files: [RatboxFile]
    private(set) var links: [String] = []

    init(files: [RatboxFile]) { self.files = files }

    // A failed or cancelled batch never writes a partial list over the user's clipboard.
    // Retain successful receipts and the original upload IDs for an explicit retry.
    func save(
        using uploader: RatboxUploader, progress: @escaping @MainActor @Sendable (Int, Int) -> Void,
        copy: (String) -> Void
    ) async throws {
        guard !files.isEmpty else { throw RatboxIssue.unsupported }
        for i in links.count..<files.count {
            try Task.checkCancellation()
            progress(i, 0)
            let link = try await uploader.put(files[i]) { bytes in await progress(i, bytes) }
            try Task.checkCancellation()
            links.append(link)
        }
        try Task.checkCancellation()
        copy(links.joined(separator: "\n"))
    }
}
