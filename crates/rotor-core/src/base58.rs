//! Base58Check and WIF encoding.

use crate::hashes::sha256d;
use crate::scalar::Scalar;

const WIF_VERSION: u8 = 0x80;
const P2PKH_VERSION: u8 = 0x00;
const WIF_COMPRESSED_FLAG: u8 = 0x01;

/// Decode a Base58Check string and verify its four-byte double-SHA256
/// checksum.
pub fn decode_check(text: &str) -> Result<Vec<u8>, String> {
    let raw = bs58::decode(text)
        .into_vec()
        .map_err(|err| format!("Invalid Base58 string: {err}"))?;
    if raw.len() < 4 {
        return Err("Invalid Base58Check string: too short".to_owned());
    }
    let (payload, checksum) = raw.split_at(raw.len() - 4);
    let calculated = sha256d(payload);
    if calculated[..4] != *checksum {
        return Err("Invalid Base58Check checksum".to_owned());
    }
    Ok(payload.to_vec())
}

/// Append a four-byte double-SHA256 checksum and encode as Base58.
pub fn encode_check(payload: &[u8]) -> String {
    let checksum = sha256d(payload);
    let mut data = Vec::with_capacity(payload.len() + 4);
    data.extend_from_slice(payload);
    data.extend_from_slice(&checksum[..4]);
    bs58::encode(data).into_string()
}

/// Decode a WIF private key, returning the scalar and whether the key is
/// compressed.
pub fn decode_wif(text: &str) -> Result<(Scalar, bool), String> {
    let data = decode_check(text)?;
    match data.first() {
        Some(&WIF_VERSION) => {}
        Some(&version) => {
            return Err(format!("Invalid WIF version: 0x{version:02x}"));
        }
        None => return Err("Invalid WIF: empty payload".to_owned()),
    }

    let key_bytes: [u8; 32] = data
        .get(1..33)
        .ok_or_else(|| "Invalid WIF: payload shorter than the private key".to_owned())?
        .try_into()
        .expect("slice of 32 bytes");
    let scalar = Scalar::from_bytes_be(&key_bytes)
        .ok_or_else(|| "Invalid WIF: private key is not below the curve order".to_owned())?;

    let compressed = match data.len() {
        33 => false,
        34 if data[33] == WIF_COMPRESSED_FLAG => true,
        34 => return Err("Invalid WIF: bad compression flag".to_owned()),
        length => return Err(format!("Invalid WIF payload length: {length}")),
    };

    Ok((scalar, compressed))
}

/// P2PKH address for a hash160; `compressed` is part of the signature for
/// parity with the C++ code but does not affect the address itself.
pub fn address_from_hash160(hash: &[u8; 20], _compressed: bool) -> String {
    let mut payload = [0u8; 21];
    payload[0] = P2PKH_VERSION;
    payload[1..].copy_from_slice(hash);
    encode_check(&payload)
}

pub fn wif_encode(key: &Scalar, compressed: bool) -> String {
    wif_encode_with_version(key, compressed, WIF_VERSION)
}

/// Encode a WIF private key with an explicit version byte (for example
/// Litecoin `0xb0` or Dogecoin `0x9e`).
pub fn wif_encode_with_version(key: &Scalar, compressed: bool, version: u8) -> String {
    let mut payload = [0u8; 34];
    payload[0] = version;
    payload[1..33].copy_from_slice(&key.to_bytes_be());
    let length = if compressed {
        payload[33] = WIF_COMPRESSED_FLAG;
        34
    } else {
        33
    };
    encode_check(&payload[..length])
}

/// Ripple's base58 alphabet, used by XRP classic addresses.
const RIPPLE_ALPHABET: &[u8; 58] = b"rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";

/// Decode a Ripple Base58Check address and verify its four-byte double-SHA256
/// checksum. The returned payload includes Ripple's leading version byte.
pub fn decode_ripple(text: &str) -> Result<Vec<u8>, String> {
    let raw = bs58::decode(text)
        .with_alphabet(bs58::Alphabet::RIPPLE)
        .into_vec()
        .map_err(|err| format!("Invalid Ripple Base58 string: {err}"))?;
    if raw.len() < 4 {
        return Err("Invalid Ripple address: too short".to_owned());
    }
    let (payload, checksum) = raw.split_at(raw.len() - 4);
    let calculated = sha256d(payload);
    if calculated[..4] != *checksum {
        return Err("Invalid Ripple address checksum".to_owned());
    }
    Ok(payload.to_vec())
}

/// Decode a plain Base58 string with the Bitcoin alphabet, without a checksum.
///
/// Leading `1` characters map to leading zero bytes and an empty string decodes
/// to an empty vector. Any character outside the alphabet is an error. Solana
/// public keys and program IDs use this format.
pub fn decode(text: &str) -> Result<Vec<u8>, String> {
    bs58::decode(text)
        .into_vec()
        .map_err(|err| format!("Invalid Base58 string: {err}"))
}

/// Encode bytes with Ripple's base58 alphabet. The checksum is the caller's
/// responsibility; this only replaces the alphabet, so the same bytes encode
/// differently from Bitcoin base58.
pub fn encode_ripple(data: &[u8]) -> String {
    let zeros = data.iter().take_while(|&&byte| byte == 0).count();
    let mut digits: Vec<u8> = Vec::with_capacity(data.len() * 138 / 100 + 1);
    for &byte in &data[zeros..] {
        let mut carry = u32::from(byte);
        for digit in &mut digits {
            let value = (u32::from(*digit) << 8) | carry;
            *digit = (value % 58) as u8;
            carry = value / 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let mut out = String::with_capacity(zeros + digits.len());
    for _ in 0..zeros {
        out.push(char::from(RIPPLE_ALPHABET[0]));
    }
    for &digit in digits.iter().rev() {
        out.push(char::from(RIPPLE_ALPHABET[digit as usize]));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_plain_base58_round_trips_bytes() {
        for bytes in [
            vec![],
            vec![0],
            vec![0, 0, 0],
            vec![0, 1, 2, 3],
            (0u8..=255).collect::<Vec<u8>>(),
            vec![255; 32],
        ] {
            let text = bs58::encode(&bytes).into_string();
            assert_eq!(decode(&text).unwrap(), bytes, "round trip for {text}");
        }
    }

    #[test]
    fn decode_plain_base58_leading_ones_are_zero_bytes() {
        assert_eq!(decode("").unwrap(), Vec::<u8>::new());
        assert_eq!(decode("1").unwrap(), vec![0]);
        assert_eq!(decode("111").unwrap(), vec![0, 0, 0]);
        assert_eq!(decode("1z").unwrap(), vec![0, 57]);
    }

    #[test]
    fn decode_plain_base58_rejects_invalid_characters() {
        for text in ["0", "O", "I", "l", "abc def", "привет", "1+1"] {
            let error = decode(text).expect_err("invalid character must fail");
            assert!(
                error.contains("Invalid Base58 string"),
                "unexpected error for {text:?}: {error}"
            );
        }
    }

    #[test]
    fn decode_plain_base58_decodes_solana_program_ids_to_32_bytes() {
        let token = decode("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA").unwrap();
        let ata = decode("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL").unwrap();
        assert_eq!(token.len(), 32);
        assert_eq!(ata.len(), 32);
        // The token program ID is the well-known 0x06... prefix; anchor one byte
        // so the test pins the alphabet and not just the length.
        assert_eq!(token[0], 0x06);
        assert_eq!(ata[0], 0x8c);
    }
}
