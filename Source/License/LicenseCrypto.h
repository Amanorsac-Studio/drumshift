// ============================================================================
//  LicenseCrypto.h -- the small amount of cryptography DRUMSHIFT actually
//  needs for licensing. Adapted directly from PerformLive's StoreCrypto.h
//  (same company-wide signing key, same verification approach) -- see that
//  file for the full reasoning behind each choice; not repeated here.
//
//  Two jobs, both delegated to the operating system:
//
//    1. SECRET STORAGE. The cached license/activation proof is encrypted so
//       that it is bound to this user on this machine. A copied file cannot
//       be decrypted elsewhere.
//         Windows: DPAPI (CryptProtectData).
//         macOS:   AES-256 (CommonCrypto) under a key derived from the Mac's
//                  hardware UUID + login name -- see the macOS block for why
//                  this is used instead of the Keychain.
//
//    2. SIGNATURE VERIFICATION. P-256, against the public key compiled into
//       the binary (LicenseKeys.h) -- no ASN.1 parser, no hand-rolled curve
//       arithmetic, no vendored crypto library.
//         Windows: BCrypt.        macOS: Security.framework (SecKey).
//       Both verify the same wire format (raw r||s over a SHA-256 digest),
//       so the server signs exactly one way for every platform.
//
//  Every failure is a plain "false"/empty result, never a crash or a dialog:
//  a stored blob can legitimately become undecryptable (profile moved, admin
//  password reset, Mac migrated to new hardware), and the correct response is
//  to quietly ask for the license key again, not to alarm a user mid-session
//  in their DAW.
// ============================================================================
#pragma once

#include <juce_core/juce_core.h>
#include <juce_cryptography/juce_cryptography.h>
#include "LicenseKeys.h"

#include <cstdint>
#include <cstring>

#if JUCE_WINDOWS
 #include <windows.h>
 #include <wincrypt.h>
 #include <bcrypt.h>
 #pragma comment (lib, "crypt32.lib")
 #pragma comment (lib, "bcrypt.lib")
 #ifndef STATUS_SUCCESS
  #define STATUS_SUCCESS ((NTSTATUS) 0x00000000L)
 #endif
#elif JUCE_MAC
 #include <CoreFoundation/CoreFoundation.h>
 #include <Security/Security.h>
 #include <CommonCrypto/CommonCryptor.h>
 #include <IOKit/IOKitLib.h>
#endif

namespace amanorsacstudio
{
namespace licensecrypto
{

// Mixed into every platform's storage key so a blob written by a different
// product (or a future incompatible format) is rejected rather than misread.
inline const char* storageEntropyString() { return "DRUMSHIFT/license/v1"; }

// ------------------------------------------------------- secret storage ----

#if JUCE_WINDOWS

inline juce::MemoryBlock protectSecret (const juce::MemoryBlock& plaintext)
{
    if (plaintext.getSize() == 0)
        return {};

    DATA_BLOB in {};
    in.pbData = (BYTE*) plaintext.getData();
    in.cbData = (DWORD) plaintext.getSize();

    DATA_BLOB entropy {};
    entropy.pbData = (BYTE*) storageEntropyString();
    entropy.cbData = (DWORD) std::strlen (storageEntropyString());

    DATA_BLOB out {};
    // CRYPTPROTECT_UI_FORBIDDEN: never blocks on a UI prompt, fails instead -
    // a call that could silently stall the audio/message thread is not
    // acceptable here. LOCAL_MACHINE is deliberately NOT set: that would let
    // every user on this PC decrypt the blob.
    if (! CryptProtectData (&in, L"DRUMSHIFT", &entropy, nullptr, nullptr,
                            CRYPTPROTECT_UI_FORBIDDEN, &out))
        return {};

    juce::MemoryBlock result (out.pbData, out.cbData);
    juce::zeromem (out.pbData, out.cbData);
    LocalFree (out.pbData);
    return result;
}

inline juce::MemoryBlock unprotectSecret (const juce::MemoryBlock& ciphertext)
{
    if (ciphertext.getSize() == 0)
        return {};

    DATA_BLOB in {};
    in.pbData = (BYTE*) ciphertext.getData();
    in.cbData = (DWORD) ciphertext.getSize();

    DATA_BLOB entropy {};
    entropy.pbData = (BYTE*) storageEntropyString();
    entropy.cbData = (DWORD) std::strlen (storageEntropyString());

    DATA_BLOB out {};
    if (! CryptUnprotectData (&in, nullptr, &entropy, nullptr, nullptr,
                              CRYPTPROTECT_UI_FORBIDDEN, &out))
        return {};   // caller re-asks for the license key; see file header

    juce::MemoryBlock result (out.pbData, out.cbData);
    juce::zeromem (out.pbData, out.cbData);
    LocalFree (out.pbData);
    return result;
}

inline bool secretStorageIsEncrypted() { return true; }

#elif JUCE_MAC

// The Keychain would be the obvious DPAPI analogue, but a keychain item is
// ACL'd to the *application* that created it - and a plugin runs inside
// whichever DAW loaded it. An item written from Logic would make Ableton pop
// "DRUMSHIFT wants to use your keychain", then Reaper, then every other host,
// which is exactly the mid-session interruption the file header rules out.
//
// Instead: AES-256 under a key derived from this Mac's hardware UUID and the
// login name. A copied file is useless on another machine or account, and the
// license key never sits on disk in the clear. This is a smaller guarantee
// than DPAPI (root on this machine could re-derive the key), which is fine -
// the proof is server-signed and device-bound, so it is not what stops sharing.

template <typename RefType>
struct ScopedCF
{
    RefType ref {};
    ~ScopedCF() { if (ref != nullptr) CFRelease (ref); }
};

inline constexpr uint8_t kSecretMagic[4] = { 'S', 'O', 'L', '1' };

inline juce::String platformUuid()
{
    juce::String result;

    // Port 0 == kIOMainPortDefault (and the older kIOMasterPortDefault) -
    // spelled as 0 so this compiles cleanly on every SDK that has either name.
    io_service_t service = IOServiceGetMatchingService (0, IOServiceMatching ("IOPlatformExpertDevice"));
    if (service == 0)
        return result;

    if (CFTypeRef prop = IORegistryEntryCreateCFProperty (service, CFSTR (kIOPlatformUUIDKey), kCFAllocatorDefault, 0))
    {
        if (CFGetTypeID (prop) == CFStringGetTypeID())
        {
            char buffer[128] = {};
            if (CFStringGetCString ((CFStringRef) prop, buffer, sizeof (buffer), kCFStringEncodingUTF8))
                result = juce::String::fromUTF8 (buffer);
        }
        CFRelease (prop);
    }

    IOObjectRelease (service);
    return result;
}

inline bool deriveMachineKey (uint8_t (&key)[kCCKeySizeAES256])
{
    const auto uuid = platformUuid();
    if (uuid.isEmpty())
        return false;

    const auto material = uuid + "|" + juce::SystemStats::getLogonName() + "|" + storageEntropyString();
    juce::SHA256 hash (material.toRawUTF8(), (size_t) material.getNumBytesAsUTF8());
    auto raw = hash.getRawData();
    if (raw.getSize() != kCCKeySizeAES256)
        return false;

    std::memcpy (key, raw.getData(), kCCKeySizeAES256);
    return true;
}

// Blob layout: magic (4) || IV (16) || AES-256-CBC ciphertext, PKCS#7 padded.
inline juce::MemoryBlock protectSecret (const juce::MemoryBlock& plaintext)
{
    if (plaintext.getSize() == 0)
        return {};

    uint8_t key[kCCKeySizeAES256];
    if (! deriveMachineKey (key))
        return {};

    uint8_t iv[kCCBlockSizeAES128];
    if (SecRandomCopyBytes (kSecRandomDefault, sizeof (iv), iv) != errSecSuccess)
    {
        juce::zeromem (key, sizeof (key));
        return {};
    }

    juce::MemoryBlock cipher (plaintext.getSize() + kCCBlockSizeAES128);
    size_t moved = 0;
    const auto status = CCCrypt (kCCEncrypt, kCCAlgorithmAES, kCCOptionPKCS7Padding,
                                 key, sizeof (key), iv,
                                 plaintext.getData(), plaintext.getSize(),
                                 cipher.getData(), cipher.getSize(), &moved);
    juce::zeromem (key, sizeof (key));
    if (status != kCCSuccess)
        return {};

    juce::MemoryBlock out;
    out.append (kSecretMagic, sizeof (kSecretMagic));
    out.append (iv, sizeof (iv));
    out.append (cipher.getData(), moved);
    return out;
}

inline juce::MemoryBlock unprotectSecret (const juce::MemoryBlock& blob)
{
    constexpr size_t headerBytes = sizeof (kSecretMagic) + kCCBlockSizeAES128;
    if (blob.getSize() <= headerBytes
        || std::memcmp (blob.getData(), kSecretMagic, sizeof (kSecretMagic)) != 0)
        return {};

    uint8_t key[kCCKeySizeAES256];
    if (! deriveMachineKey (key))
        return {};

    const auto* bytes = static_cast<const uint8_t*> (blob.getData());
    const size_t cipherBytes = blob.getSize() - headerBytes;

    juce::MemoryBlock plain (cipherBytes + kCCBlockSizeAES128);
    size_t moved = 0;
    const auto status = CCCrypt (kCCDecrypt, kCCAlgorithmAES, kCCOptionPKCS7Padding,
                                 key, sizeof (key), bytes + sizeof (kSecretMagic),
                                 bytes + headerBytes, cipherBytes,
                                 plain.getData(), plain.getSize(), &moved);
    juce::zeromem (key, sizeof (key));
    if (status != kCCSuccess)
        return {};   // caller re-asks for the license key; see file header

    plain.setSize (moved);
    return plain;
}

inline bool secretStorageIsEncrypted() { return true; }

#else

inline juce::MemoryBlock protectSecret   (const juce::MemoryBlock& b) { return b; }
inline juce::MemoryBlock unprotectSecret (const juce::MemoryBlock& b) { return b; }
inline bool secretStorageIsEncrypted() { return false; }

#endif

// ------------------------------------------------------- signature verification --

/**
 * Verifies a P-256 signature over `message`, raw IEEE-P1363 (r || s, 64
 * bytes) -- not DER, so no ASN.1 parser is needed on this path.
 */
inline bool verifySignature (const void* message, size_t messageBytes,
                             const void* signature, size_t signatureBytes)
{
    if (! kLicenseSigningKeyConfigured)
        return false;
    if (message == nullptr || signature == nullptr || signatureBytes != 64)
        return false;
    if (sizeof (kLicenseSigningKey) != 65 || kLicenseSigningKey[0] != 0x04)
        return false;

#if JUCE_WINDOWS
    struct { BCRYPT_ECCKEY_BLOB header; uint8_t xy[64]; } blob {};
    blob.header.dwMagic = BCRYPT_ECDSA_PUBLIC_P256_MAGIC;
    blob.header.cbKey   = 32;
    std::memcpy (blob.xy, kLicenseSigningKey + 1, 64);

    BCRYPT_ALG_HANDLE algo = nullptr;
    if (BCryptOpenAlgorithmProvider (&algo, BCRYPT_ECDSA_P256_ALGORITHM, nullptr, 0) != STATUS_SUCCESS)
        return false;

    BCRYPT_KEY_HANDLE key = nullptr;
    NTSTATUS status = BCryptImportKeyPair (algo, nullptr, BCRYPT_ECCPUBLIC_BLOB, &key,
                                           (PUCHAR) &blob, (ULONG) sizeof (blob), 0);
    if (status != STATUS_SUCCESS)
    {
        BCryptCloseAlgorithmProvider (algo, 0);
        return false;
    }

    juce::SHA256 digest (message, messageBytes);
    auto digestBlock = digest.getRawData();

    status = BCryptVerifySignature (key, nullptr,
                                    (PUCHAR) digestBlock.getData(), (ULONG) digestBlock.getSize(),
                                    (PUCHAR) signature, (ULONG) signatureBytes, 0);

    BCryptDestroyKey (key);
    BCryptCloseAlgorithmProvider (algo, 0);
    return status == STATUS_SUCCESS;

#elif JUCE_MAC
    // SecKey imports an EC public key as the X9.63 uncompressed point, which
    // is exactly the 0x04 || X || Y layout LicenseKeys.h already holds.
    ScopedCF<CFDataRef> keyData { CFDataCreate (kCFAllocatorDefault, kLicenseSigningKey, (CFIndex) sizeof (kLicenseSigningKey)) };

    const int keyBits = 256;
    ScopedCF<CFNumberRef> keyBitsNumber { CFNumberCreate (kCFAllocatorDefault, kCFNumberIntType, &keyBits) };

    const void* attrKeys[]   = { kSecAttrKeyType, kSecAttrKeyClass, kSecAttrKeySizeInBits };
    const void* attrValues[] = { kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClassPublic, keyBitsNumber.ref };
    ScopedCF<CFDictionaryRef> attrs { CFDictionaryCreate (kCFAllocatorDefault, attrKeys, attrValues, 3,
                                                          &kCFTypeDictionaryKeyCallBacks,
                                                          &kCFTypeDictionaryValueCallBacks) };
    if (keyData.ref == nullptr || keyBitsNumber.ref == nullptr || attrs.ref == nullptr)
        return false;

    ScopedCF<SecKeyRef> key { SecKeyCreateWithData (keyData.ref, attrs.ref, nullptr) };
    if (key.ref == nullptr)
        return false;

    juce::SHA256 digest (message, messageBytes);
    auto digestBlock = digest.getRawData();

    ScopedCF<CFDataRef> digestData { CFDataCreate (kCFAllocatorDefault, (const UInt8*) digestBlock.getData(), (CFIndex) digestBlock.getSize()) };
    ScopedCF<CFDataRef> sigData    { CFDataCreate (kCFAllocatorDefault, (const UInt8*) signature, (CFIndex) signatureBytes) };
    if (digestData.ref == nullptr || sigData.ref == nullptr)
        return false;

    // RFC 4754 = raw r||s over a caller-supplied digest: the same wire format
    // the Windows path verifies, so the server signs one way for both.
    return SecKeyVerifySignature (key.ref, kSecKeyAlgorithmECDSASignatureRFC4754,
                                  digestData.ref, sigData.ref, nullptr) != 0;

#else
    juce::ignoreUnused (messageBytes);
    return false;   // no verifier available -> refuse, never accept
#endif
}

// ----------------------------------------------------- signed-blob format --

/**
 * Server format: base64url(json) "." base64url(sig). Verifies over the
 * ORIGINAL bytes before parsing -- parsing first and re-serialising would
 * silently change whitespace/key order and break verification.
 */
inline juce::var parseAndVerifySignedBlob (const juce::String& blob)
{
    const int dot = blob.indexOfChar ('.');
    if (dot <= 0 || dot >= blob.length() - 1)
        return {};

    auto fromBase64Url = [] (const juce::String& sIn) -> juce::MemoryBlock
    {
        juce::String s = sIn.replaceCharacter ('-', '+').replaceCharacter ('_', '/');
        while (s.length() % 4 != 0)
            s += "=";

        juce::MemoryBlock out;
        juce::MemoryOutputStream stream (out, false);
        if (! juce::Base64::convertFromBase64 (stream, s))
            return {};
        stream.flush();
        return out;
    };

    auto body = fromBase64Url (blob.substring (0, dot));
    auto sig  = fromBase64Url (blob.substring (dot + 1));

    if (body.getSize() == 0 || sig.getSize() != 64)
        return {};

    if (! verifySignature (body.getData(), body.getSize(), sig.getData(), sig.getSize()))
        return {};

    return juce::JSON::parse (juce::String::fromUTF8 ((const char*) body.getData(),
                                                      (int) body.getSize()));
}

// ------------------------------------------------------ what a proof is for --

/** This product's id in the Amanorsac catalogue, as the server signs it. */
inline constexpr const char* kLicenseAppId = "drumshift";

enum class ProofMatch { ok, notForThisDeviceOrKey, notForThisApp };

/**
 * Every Amanorsac product is signed with the same key, so a genuine signature
 * only says "this is a real Amanorsac licence". The signed "app" field says
 * which product it is for. A proof that names no app is refused as well.
 */
inline ProofMatch matchProof (const juce::var& body, const juce::String& deviceKey, const juce::String& licenseKey)
{
    if (! body.isObject()
        || body.getProperty ("deviceKey", "").toString() != deviceKey
        || body.getProperty ("licenseKey", "").toString() != licenseKey)
        return ProofMatch::notForThisDeviceOrKey;

    return body.getProperty ("app", "").toString() == kLicenseAppId ? ProofMatch::ok
                                                                    : ProofMatch::notForThisApp;
}

} // namespace licensecrypto
} // namespace amanorsacstudio
