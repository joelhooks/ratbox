import CryptoKit
import Foundation
import Security

extension RatboxSigner {
    // Keep a device-only reference in the extension's own keychain access group.
    static func device() throws -> Self {
        #if targetEnvironment(simulator)
            throw RatboxIssue.identity
        #else
            guard SecureEnclave.isAvailable, let bundle = Bundle.main.bundleIdentifier else {
                throw RatboxIssue.identity
            }
            let query: [CFString: Any] = [
                kSecClass: kSecClassGenericPassword, kSecAttrService: bundle, kSecAttrAccount: "ratbox.signing.v1",
            ]
            var item: CFTypeRef?
            let status = SecItemCopyMatching(
                query.merging([kSecReturnData: true]) { _, new in new } as CFDictionary, &item)
            let key: SecureEnclave.P256.Signing.PrivateKey
            switch status {
            case errSecSuccess:
                guard let bytes = item as? Data else { throw RatboxIssue.identity }
                key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: bytes)
            case errSecItemNotFound:
                key = try SecureEnclave.P256.Signing.PrivateKey()
                let fields: [CFString: Any] = [
                    kSecValueData: key.dataRepresentation,
                    kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                ]
                guard SecItemAdd(query.merging(fields) { _, new in new } as CFDictionary, nil) == errSecSuccess
                else { throw RatboxIssue.identity }
            default: throw RatboxIssue.identity
            }
            return Self(
                publicKey: key.publicKey, sign: { try ES256.normalize(key.signature(for: $0).rawRepresentation) })
        #endif
    }
}
