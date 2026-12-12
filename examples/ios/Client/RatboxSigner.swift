import CryptoKit
import Foundation

struct RatboxSigner: Sendable {
    let publicKey: P256.Signing.PublicKey
    let sign: @Sendable (Data) throws -> Data

    var did: String {
        let hash = SHA256.hash(data: publicKey.x963Representation).prefix(16).map { String(format: "%02x", $0) }
            .joined()
        return "did:web:share-" + hash + ".agents.ratbox.invalid"
    }

    // The grant uses the same public-only envelope as `ratbox whoami`.
    func enrollment() throws -> String {
        let point = publicKey.x963Representation
        let keyID = did + "#atproto"
        let jwk = Value.map([
            "kty": .string("EC"), "crv": .string("P-256"),
            "x": .string(Data(point.dropFirst().prefix(32)).base64url),
            "y": .string(Data(point.suffix(32)).base64url),
        ])
        let method = Value.map(["controller": .string(did), "id": .string(keyID), "publicKeyJwk": jwk])
        let doc = Value.map([
            "id": .string(did), "authentication": .array([.string(keyID)]),
            "keyAgreement": .array([]), "verificationMethod": .array([method]),
        ])
        let result = Value.map(["document": doc, "access": .string("read")])
        return String(decoding: try Value.map(["ok": .bool(true), "result": result]).jsonData(), as: UTF8.self)
    }

    func token(audience: String, operation: RatboxUploader.Operation) throws -> String {
        do {
            return try ServiceToken.make(
                did: did, audience: audience, method: "app.ratbox." + operation.rawValue, sign: sign)
        } catch { throw RatboxIssue.identity }
    }
}
