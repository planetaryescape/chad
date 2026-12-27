import Foundation
import Security

enum RecordingCloudKeychain {
    private static let service = "dev.planetaryescape.chad.recording-cloud"

    static func makeToken() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw RecordingCloudError.unavailable
        }
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func read(account: String) throws -> RecordingCloudCredential? {
        var query = query(account)
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else {
            throw RecordingCloudError.unavailable
        }
        do {
            let value = try JSONDecoder().decode(RecordingCloudCredential.self, from: data)
            guard UUID(uuidString: value.deviceID) != nil, value.token.utf8.count == 43 else {
                throw RecordingCloudError.invalidResponse
            }
            return value
        } catch {
            throw RecordingCloudError.invalidResponse
        }
    }

    static func save(_ value: RecordingCloudCredential, account: String) throws {
        let key = query(account)
        let data = try JSONEncoder().encode(value)
        let changes: [CFString: Any] = [
            kSecValueData: data,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(key as CFDictionary, changes as CFDictionary)
        if status == errSecItemNotFound {
            var item = key
            for (key, value) in changes { item[key] = value }
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else {
                throw RecordingCloudError.unavailable
            }
        } else if status != errSecSuccess {
            throw RecordingCloudError.unavailable
        }
    }

    static func clear(account: String) throws {
        let status = SecItemDelete(query(account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw RecordingCloudError.unavailable
        }
    }

    private static func query(_ account: String) -> [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: account,
        ]
    }
}
