import CryptoKit
import Foundation
import Security

/// The cloud's public key for sealing tool credentials (`GET /api/v1/tool-credentials/sealing-key`).
nonisolated struct SealingKey: Codable, Equatable {
    let keyId: String
    let algorithm: String
    /// Base64 of the SubjectPublicKeyInfo DER.
    let publicKey: String
    /// The cloud takes the addresses a connector's key is for; one that doesn't say so refuses them.
    var takesAddresses: Bool?
    /// The cloud lets a saved key name the one that it may replace; one that doesn't say so refuses that.
    var takesKnownSavedAt: Bool?
}

/// A credential map sealed on this device (sealed key v1): only the cloud's KMS key can open it,
/// and only for the account and tool it was sealed for.
nonisolated struct SealedCredential: Codable, Equatable {
    var v = 1
    let keyId: String
    /// RSA-OAEP (SHA-256) over the AES key.
    let wrappedKey: String
    let iv: String
    /// AES-256-GCM output with the 16-byte tag at the end.
    let ciphertext: String
}

nonisolated enum CredentialSealingError: Error {
    case unsupportedAlgorithm
    case badPublicKey
    case encryptionFailed
}

/// Seals a credential map before it leaves the device, so the proxy only ever passes it on.
nonisolated enum CredentialSealing {
    static let algorithm = "RSAES_OAEP_SHA_256"
    private static let rsaEncryptionOID: [UInt8] = [0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x01]

    /// Binds the sealed value to one account and one tool: a copied blob fails anywhere else.
    static func aad(customerId: String, toolType: String) -> Data {
        Data("gfy-tool-credential:v1\n\(customerId)\n\(toolType)".utf8)
    }

    /// An LLM or embedding key's row in the cloud: the account and the vendor as the cloud stores it (OPENAI, CLAUDE, VOYAGE, ...).
    static func vendorKeyAad(customerId: String, vendor: String) -> Data {
        Data("gfy-vendor-key:v1\n\(customerId)\n\(vendor)".utf8)
    }

    /// The account's vector database connection, sealed as one `{endpoint, token}` document.
    static func vectorDbAad(customerId: String, vendor: String) -> Data {
        Data("gfy-vectordb:v1\n\(customerId)\n\(vendor)".utf8)
    }

    static func seal(_ credentials: [String: String], customerId: String, toolType: String, with key: SealingKey) throws -> SealedCredential {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try seal(try encoder.encode(credentials), aad: aad(customerId: customerId, toolType: toolType), with: key)
    }

    /// Seals one text (a key, or a JSON document) under `aad`.
    static func seal(text: String, aad: Data, with key: SealingKey) throws -> SealedCredential {
        try seal(Data(text.utf8), aad: aad, with: key)
    }

    static func seal(_ plaintext: Data, aad: Data, with key: SealingKey) throws -> SealedCredential {
        guard key.algorithm == algorithm else { throw CredentialSealingError.unsupportedAlgorithm }
        guard let spki = Data(base64Encoded: key.publicKey) else { throw CredentialSealingError.badPublicKey }
        let publicKey = try rsaPublicKey(spki: spki)
        let aesKey = SymmetricKey(size: .bits256)
        let nonce = AES.GCM.Nonce()
        let ciphertext = try encrypt(plaintext, key: aesKey, nonce: nonce, aad: aad)
        let rawKey = aesKey.withUnsafeBytes { Data($0) }
        var error: Unmanaged<CFError>?
        guard let wrapped = SecKeyCreateEncryptedData(publicKey, .rsaEncryptionOAEPSHA256, rawKey as CFData, &error) as Data? else {
            throw CredentialSealingError.encryptionFailed
        }
        return SealedCredential(
            keyId: key.keyId,
            wrappedKey: wrapped.base64EncodedString(),
            iv: nonce.withUnsafeBytes { Data($0) }.base64EncodedString(),
            ciphertext: ciphertext.base64EncodedString()
        )
    }

    /// AES-256-GCM, the tag appended to the ciphertext.
    static func encrypt(_ plaintext: Data, key: SymmetricKey, nonce: AES.GCM.Nonce, aad: Data) throws -> Data {
        let box = try AES.GCM.seal(plaintext, using: key, nonce: nonce, authenticating: aad)
        return box.ciphertext + box.tag
    }

    /// The RSA key from SubjectPublicKeyInfo DER. `SecKeyCreateWithData` takes the PKCS#1
    /// RSAPublicKey inside it, so the algorithm wrapper is checked and stripped.
    static func rsaPublicKey(spki: Data) throws -> SecKey {
        let attributes: [CFString: Any] = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeyClass: kSecAttrKeyClassPublic]
        var error: Unmanaged<CFError>?
        guard let key = SecKeyCreateWithData(try pkcs1(spki: spki) as CFData, attributes as CFDictionary, &error),
              SecKeyIsAlgorithmSupported(key, .encrypt, .rsaEncryptionOAEPSHA256) else {
            throw CredentialSealingError.badPublicKey
        }
        return key
    }

    /// SEQUENCE { SEQUENCE { rsaEncryption OID, NULL }, BIT STRING { 0, RSAPublicKey } }.
    static func pkcs1(spki: Data) throws -> Data {
        var outer = DERReader(Array(spki))
        var info = DERReader(try outer.read(tag: 0x30))
        let algorithm = try info.read(tag: 0x30)
        guard algorithm.starts(with: rsaEncryptionOID) else { throw CredentialSealingError.badPublicKey }
        let bits = try info.read(tag: 0x03)
        guard bits.first == 0, bits.count > 1 else { throw CredentialSealingError.badPublicKey }
        return Data(bits.dropFirst())
    }

    private struct DERReader {
        private let bytes: [UInt8]
        private var offset = 0

        init(_ bytes: [UInt8]) { self.bytes = bytes }

        mutating func read(tag: UInt8) throws -> [UInt8] {
            guard offset + 2 <= bytes.count, bytes[offset] == tag else { throw CredentialSealingError.badPublicKey }
            offset += 1
            var length = Int(bytes[offset])
            offset += 1
            if length & 0x80 != 0 {
                let count = length & 0x7F
                guard count > 0, count <= 4, offset + count <= bytes.count else { throw CredentialSealingError.badPublicKey }
                length = bytes[offset..<offset + count].reduce(0) { $0 << 8 | Int($1) }
                offset += count
            }
            guard offset + length <= bytes.count else { throw CredentialSealingError.badPublicKey }
            defer { offset += length }
            return Array(bytes[offset..<offset + length])
        }
    }
}
