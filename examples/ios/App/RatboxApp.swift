import SwiftUI

@main
struct RatboxApp: App {
    var body: some Scene {
        WindowGroup {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    Image(.ratboxMark).resizable().scaledToFit()
                        .frame(width: 76, height: 76)
                        .accessibilityHidden(true)
                    Text("Save to Ratbox").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
                    Text("Send a photo, PDF, link or file to an agent with Ratbox access.")
                    VStack(alignment: .leading, spacing: 18) {
                        Label("Tap **Share** in Photos, Files or Safari.", systemImage: "square.and.arrow.up")
                        Label(
                            "Choose **Save to Ratbox**. If it’s hidden, tap **View More**.", systemImage: "list.bullet")
                        Label(
                            "Tap **Save & copy link**, then paste the link into your agent chat.",
                            systemImage: "doc.on.clipboard")
                    }
                    Text(
                        "The first time you save, use **Copy public identity** to request write access from your Ratbox operator."
                    )
                    .foregroundStyle(.secondary)
                    ShareLink(item: "Sourdough log 🐀\nFold at 10:30.") {
                        Label("Share sample text", systemImage: "square.and.arrow.up")
                            .frame(maxWidth: .infinity, minHeight: 36)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Color(red: 0.43, green: 0.16, blue: 0.85))
                    Text("Use Edit Actions to add Save to Ratbox to your favorites.")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
                .labelStyle(.titleAndIcon)
                .padding(24)
                .frame(maxWidth: 540)
                .frame(maxWidth: .infinity)
            }
        }
    }
}
