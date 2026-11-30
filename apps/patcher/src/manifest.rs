//! Patch manifest parsing and validation.

use serde::Deserialize;

use crate::scan::Pattern;

pub const DEFAULT_FL_DIR: &str = r"C:\Program Files\Image-Line\FL Studio 2026";

#[derive(Debug, Deserialize)]
pub struct Manifest {
    #[serde(rename = "flVersion")]
    pub fl_version: String,
    pub file: String,
    pub sha256: String,
    pub patches: Vec<PatchSpec>,
}

#[derive(Debug, Deserialize)]
pub struct PatchSpec {
    pub id: String,
    pub kind: String,
    pub pattern: String,
    #[serde(rename = "offsetFromMatch", default)]
    pub offset_from_match: u32,
    pub orig: String,
    pub new: String,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidationError(pub String);

impl std::fmt::Display for ValidationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ValidationError {}

/// Runtime view of a validated patch: compiled pattern plus expected/desired
/// bytes at `offset_from_match`.
#[derive(Debug)]
pub struct Patch {
    pub id: String,
    pub pattern: Pattern,
    pub offset: usize,
    pub orig: Vec<u8>,
    pub new: Vec<u8>,
    pub note: Option<String>,
}

impl Manifest {
    pub fn parse(text: &str) -> Result<Self, ValidationError> {
        serde_json::from_str::<Self>(text)
            .map_err(|e| ValidationError(format!("манифест не разобран: {e}")))
    }

    pub fn validate(&self) -> Result<Vec<Patch>, ValidationError> {
        if self.fl_version.trim().is_empty() {
            return Err(ValidationError("flVersion пуст".into()));
        }
        validate_sha256(&self.sha256)?;

        let name = self.file.trim();
        if name.is_empty() {
            return Err(ValidationError("file пуст".into()));
        }
        if name.contains(['/', '\\']) || name == "." || name == ".." {
            return Err(ValidationError(format!(
                "file должен быть именем в каталоге FL, а не путём: {name}"
            )));
        }
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".exe") && !lower.ends_with(".dll") {
            return Err(ValidationError(format!(
                "file должен указывать на .exe или .dll: {name}"
            )));
        }
        if self.patches.is_empty() {
            return Err(ValidationError("в манифесте нет патчей".into()));
        }

        let mut seen = std::collections::HashSet::new();
        let mut patches = Vec::with_capacity(self.patches.len());
        for spec in &self.patches {
            let id = spec.id.trim();
            if id.is_empty() {
                return Err(ValidationError("пустой id патча".into()));
            }
            if !seen.insert(id.to_string()) {
                return Err(ValidationError(format!("дубликат id: {id}")));
            }
            if spec.kind != "bytes" {
                return Err(ValidationError(format!(
                    "{id}: поддерживается только kind=bytes, получено {}",
                    spec.kind
                )));
            }
            if spec.note.as_deref().unwrap_or("").trim().is_empty() {
                return Err(ValidationError(format!("{id}: note обязателен")));
            }

            let pattern = Pattern::parse(&spec.pattern)
                .map_err(|e| ValidationError(format!("{id}: шаблон: {e}")))?;
            let orig = pattern
                .parse_body("orig", &spec.orig)
                .map_err(|e| ValidationError(format!("{id}: {e}")))?;
            let new = pattern
                .parse_body("new", &spec.new)
                .map_err(|e| ValidationError(format!("{id}: {e}")))?;
            if orig == new {
                return Err(ValidationError(format!(
                    "{id}: orig и new совпадают — патч ничего не меняет"
                )));
            }
            if spec.offset_from_match as usize + pattern.len() > u32::MAX as usize {
                return Err(ValidationError(format!("{id}: offsetFromMatch слишком велик")));
            }

            patches.push(Patch {
                id: id.to_string(),
                pattern,
                offset: spec.offset_from_match as usize,
                orig,
                new,
                note: spec.note.clone(),
            });
        }

        Ok(patches)
    }
}

pub fn validate_sha256(hash: &str) -> Result<(), ValidationError> {
    let hex = hash.trim();
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ValidationError(
            "sha256 должен быть 64 hex-символа".into(),
        ));
    }
    Ok(())
}

pub fn normalize_sha256(hash: &str) -> String {
    hash.trim().to_ascii_lowercase()
}

/// True when the actual product version is exactly the manifest version or a
/// point release below it (`26.1.4` accepts `26.1.4.5589`).
pub fn version_matches(manifest: &str, actual: &str) -> bool {
    let want = manifest.trim();
    let have = actual.trim();
    if want == have {
        return true;
    }
    have
        .strip_prefix(want)
        .is_some_and(|rest| rest.starts_with('.'))
}

/// SHA-256 (FIPS 180-4), self-contained to keep the crate dependency-free.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
        0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
        0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
        0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
        0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
        0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
        0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
        0x1f83d9ab, 0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for block in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, word) in block.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7)
                ^ w[i - 15].rotate_right(18)
                ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17)
                ^ w[i - 2].rotate_right(19)
                ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, value) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(value);
        }
    }

    let mut out = [0u8; 32];
    for (chunk, word) in out.as_chunks_mut::<4>().0.iter_mut().zip(h) {
        chunk.copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn hex_sha256(data: &[u8]) -> String {
    sha256(data).iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_json() -> String {
        r#"{
            "flVersion": "26.1.4.5589",
            "file": "FL64.exe",
            "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "patches": [{
                "id": "p1",
                "kind": "bytes",
                "pattern": "48 8B ?? 85",
                "offsetFromMatch": 1,
                "orig": "00 00 00 00",
                "new": "00 90 00 00",
                "note": "nop"
            }]
        }"#
        .to_string()
    }

    #[test]
    fn accepts_valid_manifest() {
        let m = Manifest::parse(&valid_json()).unwrap();
        let patches = m.validate().unwrap();
        assert_eq!(patches.len(), 1);
        assert_eq!(patches[0].offset, 1);
    }

    #[test]
    fn rejects_structural_problems() {
        let mut bad: serde_json::Value = serde_json::from_str(&valid_json()).unwrap();
        bad["file"] = "..\\evil.exe".into();
        assert!(Manifest::parse(&bad.to_string()).unwrap().validate().is_err());

        let mut bad: serde_json::Value = serde_json::from_str(&valid_json()).unwrap();
        bad["sha256"] = "abc".into();
        assert!(Manifest::parse(&bad.to_string()).unwrap().validate().is_err());

        assert!(Manifest::parse("{").is_err());
    }

    #[test]
    fn rejects_patch_problems() {
        let mut bad: serde_json::Value = serde_json::from_str(&valid_json()).unwrap();
        bad["patches"][0]["kind"] = "rva".into();
        assert!(Manifest::parse(&bad.to_string()).unwrap().validate().is_err());

        let mut bad: serde_json::Value = serde_json::from_str(&valid_json()).unwrap();
        bad["patches"][0]["orig"] = "00 00".into();
        assert!(Manifest::parse(&bad.to_string()).unwrap().validate().is_err());

        let mut bad: serde_json::Value = serde_json::from_str(&valid_json()).unwrap();
        bad["patches"][0]["id"] = " ".into();
        assert!(Manifest::parse(&bad.to_string()).unwrap().validate().is_err());

        let mut bad: serde_json::Value = serde_json::from_str(&valid_json()).unwrap();
        bad["patches"][0]["new"] = bad["patches"][0]["orig"].clone();
        assert!(Manifest::parse(&bad.to_string()).unwrap().validate().is_err());
    }

    #[test]
    fn version_gate() {
        assert!(version_matches("26.1.4.5589", "26.1.4.5589"));
        assert!(version_matches("26.1.4", "26.1.4.5589"));
        assert!(!version_matches("26.1.4.5589", "26.1.5.1"));
        assert!(!version_matches("26.1", "26.10.1"));
    }

    #[test]
    fn sha256_vectors() {
        assert_eq!(
            hex_sha256(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex_sha256(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex_sha256(&[0u8; 1000]),
            "541b3e9daa09b20bf85fa273e5cbd3e80185aa4ec298e765db87742b70138a53"
        );
    }
}
