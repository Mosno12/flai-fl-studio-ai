//! Construction of the UTF-16 environment block passed to `CreateProcessW`.
//!
//! The block is the ordinary `K=V\0...\0\0` layout; overrides replace an
//! existing key (case-insensitively, as Windows does) instead of duplicating it.

#[cfg(test)]
use std::ffi::OsString;
#[cfg(test)]
use std::os::windows::ffi::OsStringExt;

fn key_of(entry: &[u16]) -> Vec<u16> {
    let eq = entry.iter().position(|&c| c == b'=' as u16);
    match eq {
        Some(0) => {
            // Drive-relative current-directory entries look like `=C:=C:\dir`.
            let rest = &entry[1..];
            let end = rest
                .iter()
                .position(|&c| c == b'=' as u16)
                .map(|p| p + 1)
                .unwrap_or(entry.len());
            entry[..end].to_vec()
        }
        Some(p) => entry[..p].to_vec(),
        None => entry.to_vec(),
    }
}

fn eq_ascii_ignore_case(a: &[u16], b: &[u16]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(x, y)| (*x as u8).eq_ignore_ascii_case(&(*y as u8)))
}

/// Build a new environment block from `base` with `overrides` applied.
///
/// `base` may or may not end with a double NUL; the result always does.
pub fn build(base: &[u16], overrides: &[(&str, &str)]) -> Vec<u16> {
    let override_keys: Vec<Vec<u16>> = overrides
        .iter()
        .map(|(k, _)| k.encode_utf16().collect())
        .collect();

    let mut out = Vec::with_capacity(base.len() + 256);
    for entry in base.split(|&c| c == 0) {
        if entry.is_empty() {
            continue;
        }
        let key = key_of(entry);
        if override_keys.iter().any(|k| eq_ascii_ignore_case(k, &key)) {
            continue;
        }
        out.extend_from_slice(entry);
        out.push(0);
    }
    for (key, value) in overrides {
        out.extend(key.encode_utf16());
        out.push(b'=' as u16);
        out.extend(value.encode_utf16());
        out.push(0);
    }
    out.push(0);
    out
}

/// Convert an environment block back to text, for logging and tests.
#[cfg(test)]
fn entries(block: &[u16]) -> Vec<OsString> {
    block
        .split(|&c| c == 0)
        .filter(|e| !e.is_empty())
        .map(|e| OsString::from_wide(e))
        .collect()
}

/// Whether `key` appears exactly once in `block`.
#[cfg(test)]
pub fn count_key(block: &[u16], key: &str) -> usize {
    let key: Vec<u16> = key.encode_utf16().collect();
    block
        .split(|&c| c == 0)
        .filter(|e| !e.is_empty())
        .filter(|e| eq_ascii_ignore_case(&key_of(e), &key))
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wide(parts: &[&str]) -> Vec<u16> {
        let mut v = Vec::new();
        for p in parts {
            v.extend(p.encode_utf16());
            v.push(0);
        }
        v.push(0);
        v
    }

    fn value(block: &[u16], key: &str) -> OsString {
        let needle = format!("{key}=");
        entries(block)
            .into_iter()
            .find(|e| e.to_string_lossy().starts_with(&needle))
            .map(|e| e.to_string_lossy()[needle.len()..].into())
            .unwrap()
    }

    #[test]
    fn replaces_existing_value_without_duplicating() {
        let base = wide(&["Path=C:\\Windows", "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--old", "TEMP=C:\\Temp"]);
        let out = build(&base, &[("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--remote-debugging-port=9231")]);
        assert_eq!(count_key(&out, "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"), 1);
        assert_eq!(
            value(&out, "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").to_string_lossy(),
            "--remote-debugging-port=9231"
        );
        assert_eq!(value(&out, "Path").to_string_lossy(), "C:\\Windows");
        assert_eq!(value(&out, "TEMP").to_string_lossy(), "C:\\Temp");
    }

    #[test]
    fn replacement_is_case_insensitive() {
        let base = wide(&["webview2_additional_browser_arguments=old"]);
        let out = build(&base, &[("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "new")]);
        assert_eq!(count_key(&out, "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"), 1);
        assert_eq!(value(&out, "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").to_string_lossy(), "new");
    }

    #[test]
    fn appends_absent_keys() {
        let base = wide(&["Path=C:\\Windows"]);
        let out = build(&base, &[("FLAI_CDP_PORT", "9231")]);
        assert_eq!(count_key(&out, "FLAI_CDP_PORT"), 1);
        assert_eq!(value(&out, "FLAI_CDP_PORT").to_string_lossy(), "9231");
    }

    #[test]
    fn block_is_double_nul_terminated() {
        let out = build(&[], &[("A", "1")]);
        assert_eq!(&out[out.len() - 2..], &[0, 0]);
        assert_ne!(out[out.len() - 3], 0);
    }

    #[test]
    fn preserves_entries_with_equals_in_value_and_leading_equals() {
        let base = wide(&["A=x=y", "=C:=C:\\dir", "B=2"]);
        let out = build(&base, &[("C", "3")]);
        let all: Vec<String> = entries(&out).iter().map(|e| e.to_string_lossy().into()).collect();
        assert!(all.contains(&"A=x=y".to_string()));
        assert!(all.contains(&"=C:=C:\\dir".to_string()));
        assert!(all.contains(&"B=2".to_string()));
    }
}
