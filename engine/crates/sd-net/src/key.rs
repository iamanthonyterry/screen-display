//! The pairing key and the proof a controller sends instead of it, as 1.1's
//! `control-protocol.js` makes them.

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

/// No 0, O, 1 or I: the key is read off one screen and typed on another.
pub const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
pub const LENGTH: usize = 12;

/// What people type: any case, with or without dashes and spaces.
pub fn normalize(k: &str) -> String {
    k.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

pub fn is_key(k: &str) -> bool {
    let n = normalize(k);
    n.len() == LENGTH && n.bytes().all(|b| ALPHABET.contains(&b))
}

/// `ABCD-EFGH-JKMN`, as the home page shows it.
pub fn format(k: &str) -> String {
    normalize(k).as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-")
}

fn random(n: usize) -> Vec<u8> {
    let mut b = vec![0u8; n];
    getrandom::fill(&mut b).expect("the system has no random source");
    b
}

pub fn new_key() -> String {
    random(LENGTH).iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect()
}

pub fn new_nonce() -> String {
    hex::encode(random(16))
}

/// HMAC-SHA256 of the nonce, with the key in capitals and without dashes as the secret, in hex.
pub fn proof(key: &str, nonce: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(normalize(key).as_bytes()).expect("HMAC takes any key length");
    mac.update(nonce.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

/// Compares in constant time.
pub fn proof_matches(key: &str, nonce: &str, given: &str) -> bool {
    let Ok(got) = hex::decode(given.to_ascii_lowercase()) else { return false };
    if got.len() != 32 {
        return false;
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(normalize(key).as_bytes()).expect("HMAC takes any key length");
    mac.update(nonce.as_bytes());
    mac.verify_slice(&got).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_and_proofs() {
        let k = new_key();
        assert!(is_key(&k));
        assert!(is_key(&format(&k).to_lowercase()));
        assert!(!is_key("ABCD-EFGH-JKM0"), "0 is not in the alphabet");
        let p = proof("abcd-efgh-jkmn", "nonce");
        assert!(proof_matches("ABCDEFGHJKMN", "nonce", &p));
        assert!(proof_matches("ABCDEFGHJKMN", "nonce", &p.to_uppercase()));
        assert!(!proof_matches("ABCDEFGHJKMP", "nonce", &p));
        assert!(!proof_matches("ABCDEFGHJKMN", "nonce", "zz"));
    }

    #[test]
    fn proof_matches_node_crypto() {
        // node -e "console.log(require('crypto').createHmac('sha256','ABCDEFGHJKMN').update('0123abcd').digest('hex'))"
        assert_eq!(proof("ABCDEFGHJKMN", "0123abcd"), "611935c415f0b2525561245473f500460041fca68b4927dbbbf65c1c337b7824");
    }
}
