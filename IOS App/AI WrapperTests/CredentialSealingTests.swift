import CryptoKit
import Foundation
import Security
import Testing
@testable import AI_Wrapper

/// Sealed key v1 (P-UA-41): the AES part against the shared vector every client tests with, the
/// RSA part round-tripped with a key pair made here.
@MainActor
struct CredentialSealingTests {
    /// The shared vector (sealing-v1-aes-vector.json). Its fixed test key is the bytes 0 to 31 and its
    /// IV the text "defghijklmno", so both are built here rather than written out.
    private enum Vector {
        static let customerId = "CU_TEST_0001"
        static let toolType = "LINEAR"
        static let aad = "gfy-tool-credential:v1\nCU_TEST_0001\nLINEAR"
        static let plaintext = #"{"token":"test-token-not-real-123"}"#
        static let aesKeyBytes = Data(0..<32)
        static let iv = Data("defghijklmno".utf8)
        static let ciphertext = "MzmqCRKMOLwEQCuNqRFHiS2pY2SmApwGiqPJKZeOlHqnyz0niaFNhIVUUmfQrxFgjXrD"
    }

    private static let rsaEncryptionAlgorithm: [UInt8] = [0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x01, 0x05, 0x00]

    private func der(_ tag: UInt8, _ content: [UInt8]) -> [UInt8] {
        guard content.count >= 0x80 else { return [tag, UInt8(content.count)] + content }
        var length: [UInt8] = []
        var remaining = content.count
        while remaining > 0 {
            length.insert(UInt8(remaining & 0xFF), at: 0)
            remaining >>= 8
        }
        return [tag, 0x80 | UInt8(length.count)] + length + content
    }

    /// A throwaway RSA-4096 pair, the size of the cloud's key, and its public half as base64 SPKI.
    private func keyPair() throws -> (privateKey: SecKey, spki: String, pkcs1: Data) {
        let attributes: [CFString: Any] = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeySizeInBits: 4096]
        var error: Unmanaged<CFError>?
        let privateKey = try #require(SecKeyCreateRandomKey(attributes as CFDictionary, &error))
        let publicKey = try #require(SecKeyCopyPublicKey(privateKey))
        let pkcs1 = try #require(SecKeyCopyExternalRepresentation(publicKey, &error) as Data?)
        let spki = der(0x30, der(0x30, Self.rsaEncryptionAlgorithm) + der(0x03, [0x00] + Array(pkcs1)))
        return (privateKey, Data(spki).base64EncodedString(), pkcs1)
    }

    private func open(_ sealed: SealedCredential, with privateKey: SecKey, customerId: String, toolType: String) throws -> Data {
        try open(sealed, with: privateKey, aad: CredentialSealing.aad(customerId: customerId, toolType: toolType))
    }

    private func open(_ sealed: SealedCredential, with privateKey: SecKey, aad: Data) throws -> Data {
        var error: Unmanaged<CFError>?
        let wrapped = try #require(Data(base64Encoded: sealed.wrappedKey))
        let rawKey = try #require(SecKeyCreateDecryptedData(privateKey, .rsaEncryptionOAEPSHA256, wrapped as CFData, &error) as Data?)
        #expect(rawKey.count == 32)
        let combined = try #require(Data(base64Encoded: sealed.ciphertext))
        let box = try AES.GCM.SealedBox(
            nonce: AES.GCM.Nonce(data: try #require(Data(base64Encoded: sealed.iv))),
            ciphertext: combined.dropLast(16),
            tag: combined.suffix(16)
        )
        return try AES.GCM.open(box, using: SymmetricKey(data: rawKey), authenticating: aad)
    }

    @Test func theAesPartMatchesTheSharedVector() throws {
        let aad = CredentialSealing.aad(customerId: Vector.customerId, toolType: Vector.toolType)
        #expect(String(decoding: aad, as: UTF8.self) == Vector.aad)
        let ciphertext = try CredentialSealing.encrypt(
            Data(Vector.plaintext.utf8),
            key: SymmetricKey(data: Vector.aesKeyBytes),
            nonce: AES.GCM.Nonce(data: Vector.iv),
            aad: aad
        )
        #expect(ciphertext.base64EncodedString() == Vector.ciphertext)
    }

    @Test func aSealedKeyOpensWithThePrivateKeyForItsAccountAndToolOnly() throws {
        let pair = try keyPair()
        let sealingKey = SealingKey(keyId: "test-sealing-key", algorithm: "RSAES_OAEP_SHA_256", publicKey: pair.spki)
        let sealed = try CredentialSealing.seal(["token": "test-token-not-real-123"], customerId: Vector.customerId, toolType: Vector.toolType, with: sealingKey)

        #expect(sealed.v == 1)
        #expect(sealed.keyId == "test-sealing-key")
        #expect(Data(base64Encoded: sealed.iv)?.count == 12)
        #expect(Data(base64Encoded: sealed.ciphertext)?.count == Vector.plaintext.utf8.count + 16)
        let plaintext = try open(sealed, with: pair.privateKey, customerId: Vector.customerId, toolType: Vector.toolType)
        #expect(String(decoding: plaintext, as: UTF8.self) == Vector.plaintext)

        #expect(throws: (any Error).self) { try open(sealed, with: pair.privateKey, customerId: "CU_OTHER_0001", toolType: Vector.toolType) }
        #expect(throws: (any Error).self) { try open(sealed, with: pair.privateKey, customerId: Vector.customerId, toolType: "GITHUB") }
    }

    @Test func everySealHasItsOwnKeyAndIv() throws {
        let pair = try keyPair()
        let sealingKey = SealingKey(keyId: "k", algorithm: "RSAES_OAEP_SHA_256", publicKey: pair.spki)
        let first = try CredentialSealing.seal(["api_key": "same"], customerId: "CU1", toolType: "STRIPE", with: sealingKey)
        let second = try CredentialSealing.seal(["api_key": "same"], customerId: "CU1", toolType: "STRIPE", with: sealingKey)
        #expect(first.iv != second.iv)
        #expect(first.wrappedKey != second.wrappedKey)
        #expect(first.ciphertext != second.ciphertext)
    }

    @Test func theRsaKeyIsReadFromItsSpkiWrapper() throws {
        let pair = try keyPair()
        #expect(try CredentialSealing.pkcs1(spki: try #require(Data(base64Encoded: pair.spki))) == pair.pkcs1)
    }

    @Test func anotherAlgorithmOrAKeyThatIsNotSpkiIsRefused() throws {
        let pair = try keyPair()
        let wrongAlgorithm = SealingKey(keyId: "k", algorithm: "RSAES_OAEP_SHA_1", publicKey: pair.spki)
        #expect(throws: CredentialSealingError.unsupportedAlgorithm) {
            try CredentialSealing.seal(["token": "x"], customerId: "CU1", toolType: "T", with: wrongAlgorithm)
        }
        for publicKey in [pair.pkcs1.base64EncodedString(), "not base64", Data([0x30, 0x03, 0x02, 0x01, 0x00]).base64EncodedString()] {
            let bad = SealingKey(keyId: "k", algorithm: "RSAES_OAEP_SHA_256", publicKey: publicKey)
            #expect(throws: CredentialSealingError.badPublicKey) {
                try CredentialSealing.seal(["token": "x"], customerId: "CU1", toolType: "T", with: bad)
            }
        }
    }

    @Test func aStoreSendsTheSealedValueAndNeverTheCredentials() throws {
        let pair = try keyPair()
        let sealed = try CredentialSealing.seal(["token": "test-token-not-real-123"], customerId: "CU1", toolType: "LINEAR",
                                                with: SealingKey(keyId: "k", algorithm: "RSAES_OAEP_SHA_256", publicKey: pair.spki))
        let data = try JSONEncoder().encode(StoreToolCredentialsBody(toolType: "LINEAR", authType: "api_key", sealed: sealed))
        let body = try #require(JSONValue.parse(data))
        #expect(Set((body.pairs ?? []).map(\.0)) == ["toolType", "authType", "sealed"])
        #expect(Set((body["sealed"]?.pairs ?? []).map(\.0)) == ["v", "keyId", "wrappedKey", "iv", "ciphertext"])
        #expect(body["sealed"]?["v"]?.int == 1)
        #expect(!String(decoding: data, as: UTF8.self).contains("test-token-not-real-123"))

        let settingsOnly = try #require(JSONValue.parse(try JSONEncoder().encode(
            StoreToolCredentialsBody(toolType: "WEB_SEARCH", authType: "api_key", settings: ["max_searches_per_turn": "5"])
        )))
        #expect(Set((settingsOnly.pairs ?? []).map(\.0)) == ["toolType", "authType", "settings"])
    }

    /// UA-635: an LLM key, an embedding key and the vector database document each go out sealed
    /// under their own row's AAD, in place of the plain field.
    @Test func aKeySaveSendsTheSealedKeyUnderItsRowAndNeverTheKey() throws {
        let pair = try keyPair()
        let key = SealingKey(keyId: "k", algorithm: "RSAES_OAEP_SHA_256", publicKey: pair.spki)
        let secret = "sk-not-a-real-key-0123456789"
        #expect(String(decoding: CredentialSealing.vendorKeyAad(customerId: "CU1", vendor: "CLAUDE"), as: UTF8.self) == "gfy-vendor-key:v1\nCU1\nCLAUDE")
        #expect(String(decoding: CredentialSealing.vectorDbAad(customerId: "CU1", vendor: "Zilliz"), as: UTF8.self) == "gfy-vectordb:v1\nCU1\nZilliz")

        let sealed = try CredentialSealing.seal(text: secret, aad: CredentialSealing.vendorKeyAad(customerId: "CU1", vendor: "CLAUDE"), with: key)
        let data = try JSONEncoder().encode(StoreCustomerVendorApiKeyBody(aiVendor: "CLAUDE", sealed: sealed))
        let body = try #require(JSONValue.parse(data))
        #expect(Set((body.pairs ?? []).map(\.0)) == ["aiVendor", "sealed"])
        #expect(!String(decoding: data, as: UTF8.self).contains(secret))
        #expect(String(decoding: try open(sealed, with: pair.privateKey, aad: CredentialSealing.vendorKeyAad(customerId: "CU1", vendor: "CLAUDE")), as: UTF8.self) == secret)
        #expect(throws: (any Error).self) {
            try open(sealed, with: pair.privateKey, aad: CredentialSealing.vendorKeyAad(customerId: "CU1", vendor: "OPENAI"))
        }

        let embedding = try JSONEncoder().encode(StoreEmbeddingKeyBody(vendor: "VOYAGE", sealed: sealed))
        #expect(Set((try #require(JSONValue.parse(embedding)).pairs ?? []).map(\.0)) == ["vendor", "sealed"])
        let vectorDb = try JSONEncoder().encode(StoreCustomerVectorDBConfigBody(vendor: "Zilliz", sealed: sealed))
        #expect(Set((try #require(JSONValue.parse(vectorDb)).pairs ?? []).map(\.0)) == ["vendor", "sealed"])
    }

    /// UA-810: the phone reads a URL as the engine and the proxy do, so a key is saved for the address its requests go to.
    @Test func anAddressIsReadAsTheCloudReadsIt() throws {
        struct Cases: Decodable {
            struct Case: Decodable { let url: String; let address: String? }
            let addresses: [Case]
        }
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: repo.appendingPathComponent("genai-engine/tests/fixtures/key_addresses.json")))
        #expect(cases.addresses.count > 20)
        for one in cases.addresses { #expect(KeyAddress.of(one.url) == one.address, "\(one.url)") }
        #expect(KeyAddress.shown("https://crm.example.com:8443") == "crm.example.com:8443")
    }

    /// UA-810: a key goes with the addresses it was typed for, but not to a cloud that would refuse them.
    @Test func theAddressesGoWithTheKeyWhereTheCloudTakesThem() throws {
        let pair = try keyPair()
        let sealed = try CredentialSealing.seal(["token": "t"], customerId: "CU1", toolType: "NOTION",
                                                with: SealingKey(keyId: "k", algorithm: "RSAES_OAEP_SHA_256", publicKey: pair.spki))
        let request = StoreToolCredentialsRequest(toolType: "NOTION", authType: "api_key", credentials: ["token": "t"],
                                                  addresses: ["https://MCP.example.com/mcp", "https://mcp.example.com", "http://nas.local"])
        #expect(StoreToolCredentialsBody(request, sealed: sealed, takesAddresses: true).addresses == ["https://mcp.example.com", "http://nas.local"])
        #expect(StoreToolCredentialsBody(request, sealed: sealed, takesAddresses: false).addresses == nil)
    }
}
