import CoreFoundation
import Foundation

// Keep booleans, integers and explicit nulls distinct when comparing a receipt to the upload intent.
enum Value: Equatable, Sendable {
    case map([String: Value])
    case array([Value])
    case string(String)
    case int(Int64)
    case bool(Bool)
    case null

    subscript(_ key: String) -> Value? {
        guard case .map(let fields) = self else { return nil }
        return fields[key]
    }

    static func json(_ data: Data) throws -> Value {
        try fromJSON(JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]))
    }

    private static func fromJSON(_ value: Any) throws -> Value {
        switch value {
        case let object as [String: Any]: return .map(try object.mapValues(fromJSON))
        case let list as [Any]: return .array(try list.map(fromJSON))
        case let text as String: return .string(text)
        case let number as NSNumber:
            if CFGetTypeID(number) == CFBooleanGetTypeID() { return .bool(number.boolValue) }
            let n = number.doubleValue
            guard n.isFinite, n.rounded() == n, abs(n) <= 9_007_199_254_740_991 else { throw RatboxIssue.integrity }
            return .int(number.int64Value)
        case is NSNull: return .null
        default: throw RatboxIssue.integrity
        }
    }

    private var jsonObject: Any {
        switch self {
        case .map(let fields): return fields.mapValues(\.jsonObject)
        case .array(let values): return values.map(\.jsonObject)
        case .string(let text): return text
        case .int(let number): return number
        case .bool(let flag): return flag
        case .null: return NSNull()
        }
    }

    func jsonData() throws -> Data {
        try JSONSerialization.data(withJSONObject: jsonObject, options: [.sortedKeys, .fragmentsAllowed])
    }
}

extension Data {
    var base64url: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
