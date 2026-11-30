use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_flai-patcher")
}

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "flai-patcher-fixture-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let source = fixtures().join("fake-fl64.exe");
        fs::copy(source, dir.join("fake-fl64.exe")).unwrap();
        Self(dir)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run(dir: &Temp, manifest: &str, args: &[&str]) -> std::process::Output {
    let manifest = fixtures().join(manifest);
    Command::new(bin())
        .args(args)
        .arg("--manifest")
        .arg(manifest)
        .arg("--fl-dir")
        .arg(&dir.0)
        .output()
        .unwrap()
}

#[test]
fn apply_verify_restore_via_cli() {
    let dir = Temp::new();
    let target = dir.0.join("fake-fl64.exe");
    let original = fs::read(&target).unwrap();

    let check = run(&dir, "fixture.json", &["verify", "--dry-run"]);
    assert!(check.status.success(), "{:?}", check);
    assert!(!dir.0.join("fake-fl64.exe.orig").exists());
    assert_eq!(fs::read(&target).unwrap(), original);

    let dry = run(&dir, "fixture.json", &["apply", "--dry-run"]);
    assert!(dry.status.success(), "{:?}", dry);
    assert_eq!(fs::read(&target).unwrap(), original);

    let apply = run(&dir, "fixture.json", &["apply"]);
    assert!(apply.status.success(), "{:?}", apply);
    let patched = fs::read(&target).unwrap();
    assert_ne!(patched, original);
    assert!(patched
        .windows(4)
        .any(|w| w == [0x90, 0x90, 0x90, 0x90]));
    assert_eq!(fs::read(dir.0.join("fake-fl64.exe.orig")).unwrap(), original);

    let verify = run(&dir, "fixture.json", &["verify"]);
    assert!(verify.status.success(), "{:?}", verify);

    let restore = run(&dir, "fixture.json", &["restore"]);
    assert!(restore.status.success(), "{:?}", restore);
    assert_eq!(fs::read(&target).unwrap(), original);
}

#[test]
fn ambiguous_pattern_exits_4() {
    let dir = Temp::new();
    // the ambiguous fixture is its own file; copy it in
    fs::copy(
        fixtures().join("fake-fl64-ambiguous.exe"),
        dir.0.join("fake-fl64-ambiguous.exe"),
    )
    .unwrap();
    let out = run(&dir, "fixture-ambiguous.json", &["verify"]);
    assert_eq!(out.status.code(), Some(4), "{:?}", out);
}

#[test]
fn foreign_hash_exits_3_and_nothing_written() {
    let dir = Temp::new();
    let manifest = fs::read_to_string(fixtures().join("fixture.json")).unwrap();
    let broken = manifest.replace(
        &serde_json::from_str::<serde_json::Value>(&manifest).unwrap()["sha256"]
            .as_str()
            .unwrap()
            .to_string(),
        &"0".repeat(64),
    );
    let path = dir.0.join("broken.json");
    fs::write(&path, broken).unwrap();
    let out = Command::new(bin())
        .args(["apply", "--manifest"])
        .arg(&path)
        .arg("--fl-dir")
        .arg(&dir.0)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(3), "{:?}", out);
    assert!(!dir.0.join("fake-fl64.exe.orig").exists());
}

#[test]
fn unknown_id_exits_2() {
    let dir = Temp::new();
    let out = run(&dir, "fixture.json", &["apply", "--dry-run", "--id", "nope"]);
    assert_eq!(out.status.code(), Some(2), "{:?}", out);
}
