import Foundation

enum ServiceToken {
    static func make(did: String, audience: String, method: String, sign: (Data) throws -> Data) throws -> String {
        let now = Int64(Date().timeIntervalSince1970)
        let header = try Value.map(["alg": .string("ES256"), "typ": .string("JWT"), "kid": .string(did + "#atproto")])
            .jsonData().base64url
        let claims = try Value.map([
            "iss": .string(did), "aud": .string(audience), "lxm": .string(method), "iat": .int(now),
            "exp": .int(now + 60), "jti": .string(UUID().uuidString),
        ]).jsonData().base64url
        let bytes = Data("\(header).\(claims)".utf8)
        return "\(header).\(claims).\(try sign(bytes).base64url)"
    }
}

// Ratbox requires the low-S form of every P-256 signature.
enum ES256 {
    static let order: [UInt8] = [
        0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xbc, 0xe6, 0xfa, 0xad,
        0xa7, 0x17, 0x9e, 0x84, 0xf3, 0xb9, 0xca, 0xc2, 0xfc, 0x63, 0x25, 0x51,
    ]
    static let half: [UInt8] = {
        var carry: UInt8 = 0
        return order.map { b in
            let v = (b >> 1) | carry
            carry = (b & 1) << 7
            return v
        }
    }()
    static func lowS(_ d: Data) -> Bool {
        guard d.count == 64 else { return false }
        let r = Array(d.prefix(32))
        let s = Array(d.suffix(32))
        return r.contains(where: { $0 != 0 }) && r.lexicographicallyPrecedes(order) && s.contains(where: { $0 != 0 })
            && !half.lexicographicallyPrecedes(s)
    }
    static func normalize(_ d: Data) throws -> Data {
        guard d.count == 64 else { throw RatboxIssue.identity }
        let s = Array(d.suffix(32))
        var result = s
        if half.lexicographicallyPrecedes(s) {
            var borrow = 0
            for i in (0..<32).reversed() {
                let v = Int(order[i]) - Int(s[i]) - borrow
                result[i] = UInt8(truncatingIfNeeded: v)
                borrow = v < 0 ? 1 : 0
            }
        }
        let normalized = Data(d.prefix(32)) + Data(result)
        guard lowS(normalized) else { throw RatboxIssue.identity }
        return normalized
    }
}
