import CryptoKit
import Foundation

// Secure Enclave の端末キーを扱うヘルパー。標準入出力だけで話す 3 つのサブコマンドを持つ。
//   create <file>  キーを作り、包まれたキーを <file> へ 0600 で書き、公開鍵の JWK を出す
//   public <file>  包まれたキーから公開鍵の JWK を出す
//   sign <file>    標準入力のバイト列に署名し、r と s を並べた 64 バイトを出す

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

func base64url(_ data: Data) -> String {
    return data.base64EncodedString()
        .replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
}

func publicJwk(_ key: P256.Signing.PublicKey) -> String {
    // x963Representation は 0x04 || X(32) || Y(32)
    let point = key.x963Representation
    let x = point.subdata(in: 1..<33)
    let y = point.subdata(in: 33..<65)
    return "{\"kty\":\"EC\",\"crv\":\"P-256\",\"x\":\"\(base64url(x))\",\"y\":\"\(base64url(y))\"}"
}

let arguments = CommandLine.arguments
guard arguments.count == 3 else { fail("usage: se-helper create|public|sign <file>") }
let path = arguments[2]

do {
    switch arguments[1] {
    case "create":
        var cfError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &cfError
        ) else { fail("アクセス制御を作れません") }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        guard FileManager.default.createFile(
            atPath: path, contents: key.dataRepresentation, attributes: [.posixPermissions: 0o600]
        ) else { fail("キーのファイルを書けません") }
        print(publicJwk(key.publicKey))
    case "public":
        let wrapped = try Data(contentsOf: URL(fileURLWithPath: path))
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: wrapped)
        print(publicJwk(key.publicKey))
    case "sign":
        let wrapped = try Data(contentsOf: URL(fileURLWithPath: path))
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: wrapped)
        let input = FileHandle.standardInput.readDataToEndOfFile()
        // signature(for:) が SHA-256 を掛ける。rawRepresentation は r と s の 64 バイト
        let signature = try key.signature(for: input)
        FileHandle.standardOutput.write(signature.rawRepresentation)
    default:
        fail("知らないサブコマンドです: \(arguments[1])")
    }
} catch {
    fail("失敗しました: \(error)")
}
