import QuickLookThumbnailing
import SwiftUI
import UIKit
import UniformTypeIdentifiers

@MainActor
final class ShareViewController: UIViewController {
    private let model = ShareModel()

    override func viewDidLoad() {
        super.viewDidLoad()
        let host = UIHostingController(rootView: ShareCard(model: model) { [weak self] in self?.close() })
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        host.didMove(toParent: self)
        preferredContentSize = CGSize(width: 420, height: 455)
        model.prepare(extensionContext?.inputItems as? [NSExtensionItem] ?? [])
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        model.stop()
    }

    private func close() {
        model.stop()
        if model.copied {
            extensionContext?.completeRequest(returningItems: nil)
        } else {
            extensionContext?.cancelRequest(withError: NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError))
        }
    }
}

@MainActor
final class ShareModel: ObservableObject {
    enum Phase: Equatable {
        case preparing(Int, Int)
        case ready
        case saving(Int, Int)
        case failed(RatboxIssue)
        case copied
    }
    @Published private(set) var phase = Phase.preparing(0, 0)
    @Published private(set) var enrollmentCopied = false
    private(set) var skipped = 0
    private var staging: RatboxStaging?
    private var batch: RatboxBatch?
    private var task: Task<Void, Never>?
    private var signer: RatboxSigner?
    private var items: [NSExtensionItem] = []

    var files: [RatboxFile] { batch?.files ?? [] }
    var preview: RatboxFile? {
        files.count == 1 ? files.first : files.first { $0.mediaType == "text/plain" }
    }
    var links: [String] { batch?.links ?? [] }
    var copied: Bool { phase == .copied }

    func stop() {
        task?.cancel()
        task = nil
        staging = nil
        items = []
    }

    func prepare(_ items: [NSExtensionItem]) {
        self.items = items
        skipped = 0
        phase = .preparing(0, 0)
        task = Task {
            do {
                let staging = try RatboxStaging()
                let selection = try await RatboxSelection.prepare(items, staging: staging) { i, total in
                    if !Task.isCancelled { self.phase = .preparing(i, total) }
                }
                try Task.checkCancellation()
                self.staging = staging
                self.batch = RatboxBatch(files: selection.files)
                skipped = selection.skipped
                phase = .ready
            } catch {
                if !Task.isCancelled { phase = .failed(error as? RatboxIssue ?? .storage) }
            }
        }
    }

    func save() {
        guard case .ready = phase else { return }
        guard let batch else {
            prepare(items)
            return
        }
        phase = .saving(batch.links.count, 0)
        task = Task {
            do {
                let endpoint = try RatboxEndpoint(
                    Bundle.main.object(forInfoDictionaryKey: "RatboxURL") as? String ?? "")
                guard let identity = try? RatboxSigner.device() else { throw RatboxIssue.identity }
                if let signer, signer.did != identity.did { throw RatboxIssue.identity }
                signer = identity
                let uploader = RatboxUploader(endpoint: endpoint, identity: identity)
                try await batch.save(
                    using: uploader,
                    progress: { [weak self] index, count in
                        if !Task.isCancelled { self?.phase = .saving(index, count) }
                    }, copy: Self.writeLinks)
                phase = .copied
                staging = nil
            } catch {
                if !Task.isCancelled { phase = .failed(error as? RatboxIssue ?? .unavailable) }
            }
        }
    }

    func previewPastedText(_ strings: [String]) {
        guard phase == .failed(.unsupported), batch == nil else { return }
        let pasted = strings.filter { !$0.isEmpty }.map { text in
            let item = NSExtensionItem()
            item.attributedContentText = NSAttributedString(string: text)
            return item
        }
        if !pasted.isEmpty { prepare(pasted) }
    }

    func retry() {
        guard case .failed = phase else { return }
        phase = .ready
        save()
    }

    func copyEnrollment() {
        guard let text = try? signer?.enrollment() else { return }
        UIPasteboard.general.setItems(
            [[UTType.utf8PlainText.identifier: text]], options: [.expirationDate: Date.now.addingTimeInterval(600)])
        enrollmentCopied = true
    }

    func copySaved() {
        guard !links.isEmpty else { return }
        Self.writeLinks(links.joined(separator: "\n"))
        phase = .copied
        staging = nil
    }

    private static func writeLinks(_ text: String) {
        var item: [String: Any] = [UTType.utf8PlainText.identifier: text]
        if !text.contains("\n"), let url = URL(string: text) { item[UTType.url.identifier] = url as NSURL }
        UIPasteboard.general.setItems([item])
        UIAccessibility.post(
            notification: .announcement, argument: text.contains("\n") ? "Links copied" : "Link copied")
    }
}

private struct ShareCard: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @ObservedObject var model: ShareModel
    let close: () -> Void

    private var heading: some View {
        Text(
            model.copied
                ? (model.links.count == 1 ? "Link copied" : "\(model.links.count) links copied") : "Save to Ratbox"
        )
        .font(.title3.bold()).fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityAddTraits(.isHeader)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                Image(.ratboxMark).renderingMode(.original).resizable().scaledToFit()
                    .frame(width: 44, height: 44).accessibilityHidden(true)
                if typeSize.isAccessibilitySize { Spacer(minLength: 0) } else { heading }
                if model.copied {
                    Button("Copy again", action: model.copySaved).frame(minHeight: 44)
                } else {
                    Button("Cancel", action: close).frame(minHeight: 44)
                }
            }.padding(.vertical, 12)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if typeSize.isAccessibilitySize { heading }
                    if model.skipped > 0 {
                        let warning = model.skipped == 1 ? "1 item unavailable." : "\(model.skipped) items unavailable."
                        Label("\(warning) Only the files shown are included.", systemImage: "exclamationmark.triangle")
                            .font(.callout).foregroundStyle(Palette.warn).fixedSize(horizontal: false, vertical: true)
                    }
                    if model.copied {
                        Label("Paste into an agent chat with Ratbox access.", systemImage: "checkmark.circle.fill")
                            .foregroundStyle(Palette.ok)
                        if model.links.count < model.files.count {
                            Text("Only the first \(model.links.count) of \(model.files.count) files were saved.")
                                .foregroundStyle(Palette.warn)
                        }
                    } else if model.phase == .ready, let file = model.preview {
                        FilePreview(file: file)
                    }
                    ForEach(Array(model.files.enumerated()), id: \.element.id) { i, file in
                        HStack(spacing: 12) {
                            Image(systemName: i < model.links.count ? "checkmark.circle.fill" : icon(file))
                                .font(.title2).foregroundStyle(i < model.links.count ? Palette.ok : Palette.accent)
                                .frame(width: 30)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(verbatim: file.name).font(.body.weight(.medium)).lineLimit(2).truncationMode(
                                    .middle)
                                Text(ByteCountFormatter.string(fromByteCount: Int64(file.bytes), countStyle: .file))
                                    .font(.caption.monospacedDigit()).foregroundStyle(Palette.dim)
                            }
                            Spacer(minLength: 0)
                        }.padding(12).background(Palette.panel)
                        if model.copied && i < model.links.count {
                            Text(verbatim: model.links[i]).font(.footnote.monospaced()).foregroundStyle(Palette.dim)
                                .textSelection(.enabled)
                        }
                    }
                    if !model.copied {
                        Label(
                            "Shared with authorized Ratbox agents on Tailscale. No message sent.",
                            systemImage: "lock.fill"
                        )
                        .font(.subheadline).foregroundStyle(Palette.dim).fixedSize(horizontal: false, vertical: true)
                    }
                    if case .failed(let issue) = model.phase {
                        Text(issue.localizedDescription).font(.callout).foregroundStyle(Palette.err).fixedSize(
                            horizontal: false, vertical: true)
                        if issue == .authorization && model.enrollmentCopied {
                            Text("Public identity copied. Send it to your Ratbox operator.").foregroundStyle(Palette.ok)
                        }
                        if !model.links.isEmpty {
                            Button("Copy \(model.links.count) saved and finish", action: model.copySaved).frame(
                                minHeight: 44)
                        }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 16)
            }
            action.padding(.vertical, 12)
        }
        .padding(.horizontal, 20).tint(Palette.accent).foregroundStyle(Palette.fg)
        .background(Palette.bg.ignoresSafeArea())
    }

    @ViewBuilder private var action: some View {
        switch model.phase {
        case .preparing(let i, let count):
            ProgressView(count > 1 ? "Preparing \(i) of \(count)…" : "Preparing…").frame(maxWidth: .infinity)
        case .ready:
            primary(
                model.files.count == 1 ? "Save & copy link" : "Save & copy \(model.files.count) links",
                action: model.save)
        case .saving(let i, let bytes):
            if model.files.indices.contains(i) {
                let total = max(1, model.files[i].bytes)
                ProgressView(value: Double(bytes), total: Double(total)) {
                    Text(bytes == total ? "Verifying…" : "Saving \(i + 1) of \(model.files.count)…")
                }
            }
        case .failed(.unsupported):
            VStack(spacing: 8) {
                PasteButton(payloadType: String.self, onPaste: model.previewPastedText)
                Button("Retry", action: model.retry).frame(minHeight: 44)
            }.frame(maxWidth: .infinity)
        case .failed(.authorization):
            VStack(spacing: 4) {
                if !model.enrollmentCopied {
                    primary("Copy public identity", action: model.copyEnrollment)
                    Button("Retry", action: model.retry).frame(minHeight: 44)
                } else {
                    primary("Retry", action: model.retry)
                    Button("Copy public identity again", action: model.copyEnrollment).frame(minHeight: 44)
                }
            }
        #if targetEnvironment(simulator)
            case .failed(.identity):
                primary("Close preview", action: close)
        #endif
        case .failed(let reason):
            if reason != .configuration && reason != .tooLarge && reason != .conflict {
                primary("Retry", action: model.retry)
            }
        case .copied:
            primary("Done", action: close)
        }
    }

    private func primary(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(.headline).multilineTextAlignment(.center)
                .frame(maxWidth: .infinity, minHeight: 50).foregroundStyle(Palette.bg)
                .background(Palette.accent, in: RoundedRectangle(cornerRadius: 12))
        }.buttonStyle(.plain)
    }

    private func icon(_ file: RatboxFile) -> String {
        if file.mediaType.hasPrefix("image/") { return "photo" }
        if file.mediaType.hasPrefix("video/") { return "film" }
        if file.mediaType.hasPrefix("audio/") { return "waveform" }
        if file.mediaType == "application/pdf" { return "doc.richtext" }
        return "doc"
    }
}

private struct FilePreview: View {
    let file: RatboxFile
    @State private var image: UIImage?
    @State private var excerpt: String?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: 225).accessibilityHidden(true)
            } else if let excerpt {
                Text(verbatim: excerpt).font(.callout).lineLimit(6)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(12).background(Palette.panel)
            } else {
                Color.clear.frame(height: 0)
            }
        }
        .task(id: file.id) {
            if file.mediaType == "text/plain" {
                guard let handle = try? FileHandle(forReadingFrom: file.url) else { return }
                defer { try? handle.close() }
                if let bytes = try? handle.read(upToCount: 4096) {
                    excerpt = String(decoding: bytes, as: UTF8.self)
                }
                return
            }
            guard let type = UTType(mimeType: file.mediaType),
                type.conforms(to: .image) || type.conforms(to: .movie) || type == .pdf
            else { return }
            let request = QLThumbnailGenerator.Request(
                fileAt: file.url, size: CGSize(width: 340, height: 225),
                scale: 2, representationTypes: .thumbnail)
            request.contentType = type
            let result = try? await QLThumbnailGenerator.shared.generateBestRepresentation(for: request)
            if !Task.isCancelled { image = result?.uiImage }
        }
    }
}
