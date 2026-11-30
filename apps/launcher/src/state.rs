//! `%LOCALAPPDATA%\flai\cdp.json` — the hand-off file for flai-cdp / flai-agent.
//!
//! Only the port and the target FL pid are published; the file is replaced
//! atomically so a reader never sees a torn write.

use std::fs;
use std::path::{Path, PathBuf};

pub const FLAI_DIR_NAME: &str = "flai";
pub const CDP_FILE: &str = "cdp.json";
pub const BRIDGE_FILE: &str = "bridge.json";
pub const LOG_FILE: &str = "launcher.log";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CdpState {
    pub port: u16,
    pub pid: u32,
}

pub fn local_app_data() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(|| {
            std::env::var_os("USERPROFILE").map(|p| {
                let mut p = PathBuf::from(p);
                p.push("AppData");
                p.push("Local");
                p
            })
        })
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn flai_dir() -> PathBuf {
    local_app_data().join(FLAI_DIR_NAME)
}

pub fn cdp_path() -> PathBuf {
    flai_dir().join(CDP_FILE)
}

pub fn log_path() -> PathBuf {
    flai_dir().join(LOG_FILE)
}

pub fn ensure_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)
}

pub fn write(dir: &Path, state: CdpState) -> std::io::Result<()> {
    ensure_dir(dir)?;
    let path = dir.join(CDP_FILE);
    let tmp = dir.join(format!("{CDP_FILE}.tmp"));
    let body = serde_json::json!({ "port": state.port, "pid": state.pid });
    fs::write(&tmp, format!("{body}\n"))?;
    // Windows rename does not replace an existing target.
    if path.exists() {
        fs::remove_file(&path)?;
    }
    fs::rename(&tmp, &path)
}

pub fn read(dir: &Path) -> Result<CdpState, String> {
    let path = dir.join(CDP_FILE);
    let raw = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    parse(&raw)
}

pub fn parse(raw: &str) -> Result<CdpState, String> {
    let v: serde_json::Value = serde_json::from_str(raw).map_err(|e| format!("cdp.json: {e}"))?;
    let port = v
        .get("port")
        .and_then(|p| p.as_u64())
        .and_then(|p| u16::try_from(p).ok())
        .filter(|p| *p != 0)
        .ok_or_else(|| "cdp.json: нет корректного поля port".to_string())?;
    let pid = v
        .get("pid")
        .and_then(|p| p.as_u64())
        .and_then(|p| u32::try_from(p).ok())
        .ok_or_else(|| "cdp.json: нет корректного поля pid".to_string())?;
    Ok(CdpState { port, pid })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeState {
    pub port: u16,
    pub token: String,
}

pub fn bridge_path(dir: &Path) -> PathBuf {
    dir.join(BRIDGE_FILE)
}

pub fn read_bridge(dir: &Path) -> Result<BridgeState, String> {
    let path = bridge_path(dir);
    let raw = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let v: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("bridge.json: {e}"))?;
    let port = v
        .get("port")
        .and_then(|p| p.as_u64())
        .and_then(|p| u16::try_from(p).ok())
        .filter(|p| *p != 0)
        .ok_or_else(|| "bridge.json: нет корректного поля port".to_string())?;
    let token = v
        .get("token")
        .and_then(|t| t.as_str())
        .unwrap_or_default()
        .to_string();
    Ok(BridgeState { port, token })
}

pub fn remove_bridge(dir: &Path) {
    let _ = fs::remove_file(bridge_path(dir));
}

pub fn remove_if_ours(dir: &Path, pid: u32) {
    if let Ok(state) = read(dir) {
        if state.pid == pid {
            let _ = fs::remove_file(dir.join(CDP_FILE));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let d = std::env::temp_dir().join(format!("flai-launcher-test-{tag}-{n}"));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn roundtrip() {
        let d = temp_dir("roundtrip");
        let state = CdpState { port: 9231, pid: 4242 };
        write(&d, state).unwrap();
        assert_eq!(read(&d).unwrap(), state);
        let body = fs::read_to_string(d.join(CDP_FILE)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 2);
        assert_eq!(v["port"], 9231);
        assert_eq!(v["pid"], 4242);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn overwrite_keeps_single_file() {
        let d = temp_dir("overwrite");
        write(&d, CdpState { port: 1, pid: 2 }).unwrap();
        write(&d, CdpState { port: 3, pid: 4 }).unwrap();
        assert_eq!(read(&d).unwrap(), CdpState { port: 3, pid: 4 });
        assert!(!d.join("cdp.json.tmp").exists());
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn parse_validates_fields() {
        assert_eq!(parse(r#"{"port":9222,"pid":7}"#).unwrap(), CdpState { port: 9222, pid: 7 });
        assert!(parse("{}").is_err());
        assert!(parse(r#"{"port":0,"pid":7}"#).is_err());
        assert!(parse(r#"{"port":70000,"pid":7}"#).is_err());
        assert!(parse(r#"{"port":9}"#).is_err());
        assert!(parse("not json").is_err());
    }

    #[test]
    fn bridge_roundtrip_and_validation() {
        let d = temp_dir("bridge");
        let body = r#"{"port":8080,"token":"t","pid":1,"flVersion":"26.1"}"#;
        fs::write(d.join(BRIDGE_FILE), body).unwrap();
        assert_eq!(
            read_bridge(&d).unwrap(),
            BridgeState { port: 8080, token: "t".into() }
        );
        fs::write(d.join(BRIDGE_FILE), r#"{"port":0}"#).unwrap();
        assert!(read_bridge(&d).is_err());
        remove_bridge(&d);
        assert!(!d.join(BRIDGE_FILE).exists());
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn remove_only_matching_pid() {
        let d = temp_dir("remove");
        write(&d, CdpState { port: 1, pid: 2 }).unwrap();
        remove_if_ours(&d, 3);
        assert!(d.join(CDP_FILE).exists());
        remove_if_ours(&d, 2);
        assert!(!d.join(CDP_FILE).exists());
        fs::remove_dir_all(&d).unwrap();
    }
}
