//! Wildcard-aware byte pattern scanner.
//!
//! A pattern is a sequence of byte nibble pairs (`4D`, `8B`, `??`). `??`
//! matches any byte. Scanning is overlapping, so every occurrence is
//! reported, including those that start inside another match.

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pattern {
    bytes: Vec<u8>,
    mask: Vec<bool>,
    source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PatternError(pub String);

impl fmt::Display for PatternError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PatternError {}

impl Pattern {
    /// Parse a pattern such as `48 8B ?? 85 C0`. Whitespace between pairs is
    /// optional. Every pair must be two hex digits or `??`.
    pub fn parse(source: &str) -> Result<Self, PatternError> {
        let compact: String = source.chars().filter(|c| !c.is_whitespace()).collect();
        if compact.is_empty() {
            return Err(PatternError("пустой шаблон".into()));
        }
        if !compact.len().is_multiple_of(2) {
            return Err(PatternError("шаблон содержит неполный байт".into()));
        }

        let mut bytes = Vec::with_capacity(compact.len() / 2);
        let mut mask = Vec::with_capacity(compact.len() / 2);
        for (idx, pair) in compact.as_bytes().chunks(2).enumerate() {
            if pair[0] == b'?' && pair[1] == b'?' {
                bytes.push(0);
                mask.push(false);
            } else {
                let text = std::str::from_utf8(pair)
                    .map_err(|_| PatternError(format!("байт #{} не ASCII", idx)))?;
                let value = u8::from_str_radix(text, 16)
                    .map_err(|_| PatternError(format!("байт #{} не hex: {text}", idx)))?;
                bytes.push(value);
                mask.push(true);
            }
        }
        if !mask.iter().any(|m| *m) {
            return Err(PatternError("шаблон состоит только из ??".into()));
        }

        Ok(Self {
            bytes,
            mask,
            source: compact
                .as_bytes()
                .chunks(2)
                .map(|p| std::str::from_utf8(p).unwrap_or("??").to_string())
                .collect::<Vec<_>>()
                .join(" "),
        })
    }

    /// Concrete-byte pattern, used to match already-patched memory or data.
    pub fn literal(bytes: &[u8]) -> Self {
        Self {
            bytes: bytes.to_vec(),
            mask: vec![true; bytes.len()],
            source: bytes.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(" "),
        }
    }

    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    pub fn matches_at(&self, haystack: &[u8], at: usize) -> bool {
        if at + self.bytes.len() > haystack.len() {
            return false;
        }
        self.mask.iter().enumerate().all(|(i, concrete)| {
            !*concrete || haystack[at + i] == self.bytes[i]
        })
    }

    /// All offsets of the pattern, scanning with one byte of overlap.
    pub fn find_all(&self, haystack: &[u8]) -> Vec<usize> {
        if self.bytes.is_empty() || haystack.len() < self.bytes.len() {
            return Vec::new();
        }
        (0..=haystack.len() - self.bytes.len())
            .filter(|at| self.matches_at(haystack, *at))
            .collect()
    }

    /// Locate exactly one match. Two or more distinct offsets are reported as
    /// ambiguous; zero as missing.
    pub fn find_unique(&self, haystack: &[u8]) -> Result<usize, ScanError> {
        let all = self.find_all(haystack);
        match all.as_slice() {
            [] => Err(ScanError::Missing),
            [only] => Ok(*only),
            _ => Err(ScanError::Ambiguous(all)),
        }
    }

    /// Parse an `orig`/`new` byte string and require the same length as the
    /// pattern. Wildcard positions still need placeholder bytes.
    pub fn parse_body(&self, role: &str, text: &str) -> Result<Vec<u8>, PatternError> {
        let out = parse_hex_bytes(text)
            .map_err(|e| PatternError(format!("{role}: {e}")))?;
        if out.len() != self.bytes.len() {
            return Err(PatternError(format!(
                "{role}: {} байт, ожидалось {}",
                out.len(),
                self.bytes.len()
            )));
        }
        Ok(out)
    }
}

pub fn parse_hex_bytes(text: &str) -> Result<Vec<u8>, PatternError> {
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    if !compact.len().is_multiple_of(2) {
        return Err(PatternError("нечётное число hex-символов".into()));
    }
    compact
        .as_bytes()
        .chunks(2)
        .enumerate()
        .map(|(idx, pair)| {
            let text = std::str::from_utf8(pair)
                .map_err(|_| PatternError(format!("байт #{} не ASCII", idx)))?;
            u8::from_str_radix(text, 16)
                .map_err(|_| PatternError(format!("байт #{} не hex: {text}", idx)))
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScanError {
    Missing,
    Ambiguous(Vec<usize>),
}

impl fmt::Display for ScanError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ScanError::Missing => f.write_str("шаблон не найден"),
            ScanError::Ambiguous(all) => {
                write!(f, "шаблон неоднозначен, совпадений: {}", all.len())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_matches_mask() {
        let pat = Pattern::parse("48 8B ?? 85").unwrap();
        assert_eq!(pat.len(), 4);
        assert!(pat.matches_at(&[0x48, 0x8B, 0xCC, 0x85], 0));
        assert!(!pat.matches_at(&[0x48, 0x8B, 0xCC, 0x84], 0));
        assert!(pat.matches_at(&[0xFF, 0x48, 0x8B, 0x00, 0x85], 1));
    }

    #[test]
    fn finds_overlapping_matches() {
        let pat = Pattern::parse("AA AA").unwrap();
        assert_eq!(pat.find_all(&[0xAA, 0xAA, 0xAA]), vec![0, 1]);
        let masked = Pattern::parse("AA ?? AA").unwrap();
        assert_eq!(masked.find_all(&[0xAA, 0x00, 0xAA, 0xAA, 0xAA]), vec![0, 2]);
    }

    #[test]
    fn reports_missing_and_ambiguous() {
        let pat = Pattern::parse("C3").unwrap();
        assert_eq!(pat.find_unique(&[0x90, 0x90]), Err(ScanError::Missing));
        let result = pat.find_unique(&[0xC3, 0xC3]);
        assert!(matches!(&result, Err(ScanError::Ambiguous(v)) if v == &vec![0usize, 1]));
    }

    #[test]
    fn rejects_bad_patterns() {
        assert!(Pattern::parse("").is_err());
        assert!(Pattern::parse("4").is_err());
        assert!(Pattern::parse("GG").is_err());
        assert!(Pattern::parse("?? ?? ?? ?? ?? ??").is_err());
    }

    #[test]
    fn body_length_checked() {
        let pat = Pattern::parse("48 ?? 85").unwrap();
        assert_eq!(pat.parse_body("orig", "48 8B 85").unwrap(), vec![0x48, 0x8B, 0x85]);
        assert!(pat.parse_body("orig", "48 8B").is_err());
    }
}
