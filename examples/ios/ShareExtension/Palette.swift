import SwiftUI
import UIKit

@MainActor
enum Palette {
    nonisolated private static func colour(_ dark: UInt32, _ light: UInt32) -> Color {
        Color(
            uiColor: UIColor { traits in
                let hex = traits.userInterfaceStyle == .dark ? dark : light
                return UIColor(
                    red: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255,
                    blue: CGFloat(hex & 255) / 255, alpha: 1)
            })
    }
    static let bg = colour(0x18181b, 0xfafafa)
    static let panel = colour(0x202024, 0xf0f0f2)
    static let fg = colour(0xe4e4e7, 0x27272a)
    static let dim = colour(0xa1a1aa, 0x52525b)
    static let accent = colour(0xc4a7e7, 0x6d28d9)
    static let ok = colour(0xa6da95, 0x287034)
    static let warn = colour(0xeed49f, 0x855400)
    static let err = colour(0xed8796, 0xb42338)
}
