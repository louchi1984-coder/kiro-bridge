import Foundation
import Security
import Darwin

if CommandLine.arguments.count == 3 && ["--lock", "--lock-check"].contains(CommandLine.arguments[1]) {
    let fd = Darwin.open(CommandLine.arguments[2], O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard fd >= 0 else { exit(2) }
    let acquired = flock(fd, LOCK_EX | LOCK_NB) == 0
    FileHandle.standardOutput.write(Data((acquired ? "ready\n" : "busy\n").utf8))
    if acquired && CommandLine.arguments[1] == "--lock" { _ = FileHandle.standardInput.readDataToEndOfFile() }
    Darwin.close(fd)
    exit(acquired ? 0 : 3)
}

// All secret payloads travel over stdin/stdout pipes, never command arguments.
let allowed = ["kirocli:social:token", "kirocli:odic:token", "kirocli:odic:device-registration", "kirocli:external-idp:token", "local.kirobridge.accounts"]
func require(_ status: OSStatus) throws {
    if status != errSecSuccess && status != errSecItemNotFound { throw NSError(domain: "Keychain", code: Int(status)) }
}
do {
    let input = try JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile()) as! [String: Any]
    guard let service = input["service"] as? String, allowed.contains(service), let operation = input["operation"] as? String else { throw NSError(domain: "Input", code: 1) }
    var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
    if let account = input["account"] as? String { query[kSecAttrAccount as String] = account }
    var output: Any = NSNull()
    switch operation {
    case "read":
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitAll
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        try require(status)
        // macOS forbids requesting password data with kSecMatchLimitAll.
        output = try (result as? [[String: Any]] ?? []).map { row in
            let account = row[kSecAttrAccount as String] as? String ?? ""
            var one = query
            one.removeValue(forKey: kSecReturnAttributes as String)
            one[kSecAttrAccount as String] = account
            one[kSecReturnData as String] = true
            one[kSecMatchLimit as String] = kSecMatchLimitOne
            var value: CFTypeRef?
            let found = SecItemCopyMatching(one as CFDictionary, &value)
            guard found == errSecSuccess, let bytes = value as? Data else { throw NSError(domain: "Keychain", code: Int(found)) }
            return ["account": account, "data": bytes.base64EncodedString()]
        }
    case "write":
        guard input["account"] is String, let raw = input["data"] as? String, let data = Data(base64Encoded: raw) else { throw NSError(domain: "Input", code: 2) }
        let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecItemNotFound {
            query[kSecValueData as String] = data
            // Use the user's local macOS login keychain (not the iOS data-protection store).
            try require(SecItemAdd(query as CFDictionary, nil))
        } else { try require(status) }
    case "delete": try require(SecItemDelete(query as CFDictionary))
    default: throw NSError(domain: "Input", code: 3)
    }
    let data = try JSONSerialization.data(withJSONObject: ["ok": true, "data": output], options: [.fragmentsAllowed])
    FileHandle.standardOutput.write(data)
} catch {
    // Do not print error descriptions or input; either can contain auth material.
    let code = (error as NSError).code
    FileHandle.standardOutput.write(Data("{\"ok\":false,\"code\":\(code),\"error\":\"钥匙串操作未完成，请检查系统授权。\"}".utf8))
    exit(1)
}
