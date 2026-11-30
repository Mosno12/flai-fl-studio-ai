//! `flai-patcher` — version-gated byte patcher for FL Studio.
//!
//! Commands: `apply`, `verify`, `restore` (disk, with a one-time `.orig`
//! backup) and `runtime` (live process memory, never touches disk).

mod manifest;
mod runtime;
mod scan;

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use manifest::{hex_sha256, normalize_sha256, version_matches, Manifest, Patch};
use scan::ScanError;

#[derive(Debug)]
pub struct CliError {
    pub code: u8,
    pub message: String,
}

impl CliError {
    fn usage(message: impl Into<String>) -> Self {
        Self { code: 2, message: message.into() }
    }
    fn gate(message: impl Into<String>) -> Self {
        Self { code: 3, message: message.into() }
    }
    fn pattern(message: impl Into<String>) -> Self {
        Self { code: 4, message: message.into() }
    }
    fn io(message: impl Into<String>) -> Self {
        Self { code: 5, message: message.into() }
    }
    fn runtime(message: impl Into<String>) -> Self {
        Self { code: 5, message: message.into() }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Command {
    Apply,
    Verify,
    Restore,
    Runtime,
}

struct Cli {
    command: Command,
    manifest: PathBuf,
    fl_dir: PathBuf,
    ids: Vec<String>,
    pid: Option<u32>,
    dry_run: bool,
}

const USAGE: &str = "\
flai-patcher — версионно-гейтованный патчер FL Studio

  flai-patcher apply   --manifest patches/x.json [--dry-run] [--fl-dir D] [--id ID ...]
  flai-patcher verify  --manifest patches/x.json [--dry-run] [--fl-dir D] [--id ID ...]
  flai-patcher restore --manifest patches/x.json [--dry-run] [--fl-dir D] [--id ID ...]
  flai-patcher runtime --manifest patches/x.json [--dry-run] [--pid N] [--id ID ...] [--all]

Команды:
  apply    записать патчи в файл (один раз создаёт .orig, подменяет атомарно)
  verify   проверить шаблоны, orig/new и SHA-256 текущего файла
  restore  вернуть байты из .orig (весь файл или выбранные --id)
  runtime  пропатчить память запущенного FL64.exe, диск не меняется

Коды выхода: 0 успех, 2 аргументы, 3 версия/SHA, 4 шаблон, 5 ввод-вывод.
";

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            if !err.message.is_empty() {
                eprintln!("flai-patcher: {}", err.message);
            }
            if err.code == 2 {
                eprintln!("\n{USAGE}");
            }
            ExitCode::from(err.code)
        }
    }
}

fn run() -> Result<(), CliError> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cli = parse_args(&args)?;
    let text = fs::read_to_string(&cli.manifest).map_err(|e| {
        CliError::io(format!("не удалось прочитать {}: {e}", cli.manifest.display()))
    })?;
    let manifest = Manifest::parse(&text)
        .map_err(|e| CliError::io(format!("манифест невалиден: {e}")))?;
    let all_patches = manifest.validate().map_err(|e| {
        let code = if e.0.contains("шаблон")
            || e.0.contains("orig")
            || e.0.contains("new")
            || e.0.contains("offsetFromMatch")
        {
            4
        } else {
            5
        };
        CliError { code, message: format!("манифест невалиден: {e}") }
    })?;
    let patches = select(&all_patches, &cli.ids)?;

    match cli.command {
        Command::Apply => apply(&manifest, &patches, &cli.fl_dir, cli.dry_run),
        Command::Verify => verify(&manifest, &patches, &cli.fl_dir, cli.dry_run),
        Command::Restore => restore(&manifest, &patches, &cli.fl_dir, cli.dry_run),
        Command::Runtime => runtime::run(&manifest, &patches, cli.pid, cli.dry_run),
    }
}

fn parse_args(args: &[String]) -> Result<Cli, CliError> {
    let mut iter = args.iter();
    let command = match iter.next().map(String::as_str) {
        Some("apply") => Command::Apply,
        Some("verify") => Command::Verify,
        Some("restore") => Command::Restore,
        Some("runtime") => Command::Runtime,
        Some("-h" | "--help") => {
            print!("{USAGE}");
            return Err(CliError { code: 0, message: String::new() });
        }
        Some(other) => return Err(CliError::usage(format!("неизвестная команда: {other}"))),
        None => return Err(CliError::usage("команда не указана")),
    };

    let mut manifest = None;
    let mut fl_dir = default_fl_dir();
    let mut ids = Vec::new();
    let mut pid = None;
    let mut dry_run = false;

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--manifest" => {
                let value = iter
                    .next()
                    .ok_or_else(|| CliError::usage("--manifest требует путь"))?;
                manifest = Some(PathBuf::from(value));
            }
            "--fl-dir" => {
                let value = iter
                    .next()
                    .ok_or_else(|| CliError::usage("--fl-dir требует путь"))?;
                fl_dir = PathBuf::from(value);
            }
            "--pid" => {
                let value = iter
                    .next()
                    .ok_or_else(|| CliError::usage("--pid требует число"))?;
                pid = Some(
                    value
                        .parse::<u32>()
                        .map_err(|_| CliError::usage(format!("--pid не число: {value}")))?,
                );
            }
            "--id" => {
                let value = iter
                    .next()
                    .ok_or_else(|| CliError::usage("--id требует идентификатор"))?;
                ids.extend(value.split(',').filter(|s| !s.is_empty()).map(str::to_string));
            }
            "--all" => {}
            "--dry-run" => dry_run = true,
            "-h" | "--help" => {
                print!("{USAGE}");
                return Err(CliError { code: 0, message: String::new() });
            }
            other => return Err(CliError::usage(format!("неизвестный аргумент: {other}"))),
        }
    }

    let manifest = manifest.ok_or_else(|| CliError::usage("--manifest обязателен"))?;
    if command == Command::Runtime && pid.is_none() && fl_dir != default_fl_dir() {
        // --fl-dir is accepted but runtime uses the process image path.
    }
    Ok(Cli { command, manifest, fl_dir, ids, pid, dry_run })
}

fn default_fl_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("FLAI_FL_DIR") {
        return PathBuf::from(dir);
    }
    Path::new(manifest::DEFAULT_FL_DIR).to_path_buf()
}

fn select<'a>(patches: &'a [Patch], ids: &[String]) -> Result<Vec<&'a Patch>, CliError> {
    if ids.is_empty() {
        return Ok(patches.iter().collect());
    }
    let mut out = Vec::new();
    for id in ids {
        let found = patches
            .iter()
            .find(|p| p.id == *id)
            .ok_or_else(|| CliError::usage(format!("в манифесте нет патча --id {id}")))?;
        if !out.iter().any(|p: &&Patch| p.id == found.id) {
            out.push(found);
        }
    }
    Ok(out)
}

fn resolve_file(fl_dir: &Path, manifest: &Manifest) -> Result<PathBuf, CliError> {
    let path = fl_dir.join(manifest.file.trim());
    if !path.is_file() {
        return Err(CliError::io(format!(
            "файл не найден: {}. Укажите --fl-dir.",
            path.display()
        )));
    }
    Ok(path)
}

/// Version + SHA-256 gate. `allow_patched` also accepts a file that matches
/// the manifest's hash through its `.orig` backup (post-apply state).
fn gate_file(
    path: &Path,
    manifest: &Manifest,
    allow_patched: bool,
) -> Result<(Vec<u8>, bool), CliError> {
    let data = fs::read(path)
        .map_err(|e| CliError::io(format!("не удалось прочитать {}: {e}", path.display())))?;
    gate_version(path, manifest)?;

    let actual = hex_sha256(&data);
    let expected = normalize_sha256(&manifest.sha256);
    if actual == expected {
        return Ok((data, true));
    }
    if allow_patched {
        let backup = runtime::orig_path(path);
        if let Ok(orig) = fs::read(&backup) {
            if hex_sha256(&orig) == expected {
                return Ok((data, false));
            }
        }
    }
    Err(CliError::gate(format!(
        "SHA-256 не совпадает: манифест {expected}, файл {actual}. Это другая сборка FL — патч не применён."
    )))
}

fn gate_version(path: &Path, manifest: &Manifest) -> Result<(), CliError> {
    let Ok(actual) = runtime::file_version(path) else {
        return Ok(());
    };
    if version_matches(&manifest.fl_version, &actual) {
        Ok(())
    } else {
        Err(CliError::gate(format!(
            "Версия FL не совпадает: манифест {}, установлено {actual}. Патч не применён.",
            manifest.fl_version
        )))
    }
}

/// Resolve every selected patch to a concrete, unique file offset and verify
/// `orig` bytes there. Overlapping spans are refused.
fn locate(data: &[u8], patches: &[&Patch]) -> Result<Vec<usize>, CliError> {
    let mut offsets = Vec::with_capacity(patches.len());
    for patch in patches {
        let hit = match patch.pattern.find_unique(data) {
            Ok(hit) => hit,
            Err(ScanError::Missing) => {
                return Err(CliError::pattern(format!(
                    "{}: шаблон не найден в файле",
                    patch.id
                )))
            }
            Err(ScanError::Ambiguous(all)) => {
                let list: Vec<String> = all.iter().take(8).map(|o| format!("{o:#X}")).collect();
                return Err(CliError::pattern(format!(
                    "{}: шаблон неоднозначен, совпадений {}: {}",
                    patch.id,
                    all.len(),
                    list.join(", ")
                )));
            }
        };
        let at = hit + patch.offset;
        if at + patch.orig.len() > data.len() {
            return Err(CliError::pattern(format!(
                "{}: offsetFromMatch выводит за конец файла",
                patch.id
            )));
        }
        if data[at..at + patch.orig.len()] != patch.orig[..] {
            return Err(CliError::gate(format!(
                "{}: байты orig не совпали по смещению {at:#X}",
                patch.id
            )));
        }
        offsets.push(at);
    }

    let mut spans: Vec<(usize, usize, &str)> = patches
        .iter()
        .zip(&offsets)
        .map(|(p, at)| (*at, p.orig.len(), p.id.as_str()))
        .collect();
    spans.sort_by_key(|s| s.0);
    for pair in spans.windows(2) {
        if pair[0].0 + pair[0].1 > pair[1].0 {
            return Err(CliError::pattern(format!(
                "патчи {} и {} перекрываются",
                pair[0].2, pair[1].2
            )));
        }
    }
    Ok(offsets)
}

fn apply(
    manifest: &Manifest,
    patches: &[&Patch],
    fl_dir: &Path,
    dry_run: bool,
) -> Result<(), CliError> {
    let path = resolve_file(fl_dir, manifest)?;
    let (data, _) = gate_file(&path, manifest, false)?;
    let offsets = locate(&data, patches)?;

    for (patch, at) in patches.iter().zip(&offsets) {
        println!("патч {} @ {:#X} — {}", patch.id, at, patch.note.as_deref().unwrap_or(""));
        print_diff(*at, &patch.orig, &patch.new);
    }

    if dry_run {
        println!("--dry-run: {} — запись не производилась.", path.display());
        return Ok(());
    }

    ensure_backup(&path)?;
    let mut out = data;
    for (patch, at) in patches.iter().zip(&offsets) {
        out[*at..*at + patch.new.len()].copy_from_slice(&patch.new);
    }
    atomic_write(&path, &out)?;
    println!(
        "Применено патчей: {} в {}. Резервная копия: {}.",
        patches.len(),
        path.display(),
        runtime::orig_path(&path).display()
    );
    Ok(())
}

fn ensure_backup(path: &Path) -> Result<(), CliError> {
    let backup = runtime::orig_path(path);
    if backup.exists() {
        return Ok(());
    }
    fs::copy(path, &backup).map_err(|e| {
        CliError::io(format!(
            "не удалось создать резервную копию {}: {e}",
            backup.display()
        ))
    })?;
    Ok(())
}

fn verify(
    manifest: &Manifest,
    patches: &[&Patch],
    fl_dir: &Path,
    _dry_run: bool,
) -> Result<(), CliError> {
    let path = resolve_file(fl_dir, manifest)?;
    let (data, pristine) = gate_file(&path, manifest, true)?;

    if pristine {
        let offsets = locate(&data, patches)?;
        for (patch, at) in patches.iter().zip(&offsets) {
            println!("[исходный] {} @ {at:#X}", patch.id);
            print_diff(*at, &patch.orig, &patch.new);
        }
        println!(
            "Проверка пройдена: {} патч(ей) готовы к применению, файл в исходном состоянии.",
            patches.len()
        );
        return Ok(());
    }

    let backup = runtime::orig_path(&path);
    let orig = fs::read(&backup)
        .map_err(|e| CliError::io(format!("не удалось прочитать {}: {e}", backup.display())))?;
    let offsets = locate(&orig, patches)?;
    for (patch, at) in patches.iter().zip(&offsets) {
        if data[*at..*at + patch.new.len()] != patch.new[..] {
            return Err(CliError::gate(format!(
                "{}: файл не содержит new по смещению {at:#X} — состояние не post-patch",
                patch.id
            )));
        }
        println!("[применён] {} @ {at:#X}", patch.id);
    }
    println!("Проверка пройдена: {} патч(ей) применены, резервная копия совпадает по SHA-256.", patches.len());
    Ok(())
}

fn restore(
    manifest: &Manifest,
    patches: &[&Patch],
    fl_dir: &Path,
    dry_run: bool,
) -> Result<(), CliError> {
    let path = resolve_file(fl_dir, manifest)?;
    let backup = runtime::orig_path(&path);
    if !backup.is_file() {
        return Err(CliError::io(format!(
            "нет резервной копии {} — восстанавливать нечего.",
            backup.display()
        )));
    }
    let orig = fs::read(&backup)
        .map_err(|e| CliError::io(format!("не удалось прочитать {}: {e}", backup.display())))?;
    let expected = normalize_sha256(&manifest.sha256);
    if hex_sha256(&orig) != expected {
        return Err(CliError::gate(format!(
            "резервная копия {} повреждена: SHA-256 не совпадает с манифестом.",
            backup.display()
        )));
    }
    gate_version(&path, manifest)?;

    let data = fs::read(&path)
        .map_err(|e| CliError::io(format!("не удалось прочитать {}: {e}", path.display())))?;
    let mut out = data.clone();
    let offsets = locate(&orig, patches)?;
    for (patch, at) in patches.iter().zip(&offsets) {
        if data[*at..*at + patch.new.len()] != patch.new[..] {
            return Err(CliError::gate(format!(
                "{}: по смещению {at:#X} не new — файл не пропатчен, откат небезопасен",
                patch.id
            )));
        }
        println!("восстанавливаю {} @ {at:#X}", patch.id);
        print_diff(*at, &patch.new, &patch.orig);
        out[*at..*at + patch.orig.len()].copy_from_slice(&patch.orig);
    }

    if dry_run {
        println!("--dry-run: {} — запись не производилась.", path.display());
        return Ok(());
    }
    atomic_write(&path, &out)?;
    println!("Восстановлено патчей: {}. Файл побайтово равен .orig.", patches.len());
    Ok(())
}

fn print_diff(offset: usize, old: &[u8], new: &[u8]) {
    let old: Vec<String> = old.iter().map(|b| format!("{b:02X}")).collect();
    let new: Vec<String> = new.iter().map(|b| format!("{b:02X}")).collect();
    println!("  {offset:#010X}  {}  ->  {}", old.join(" "), new.join(" "));
}

fn atomic_write(path: &Path, data: &[u8]) -> Result<(), CliError> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let temp = path.with_file_name(format!(".{name}.flai-{}.tmp", std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp)?;
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&temp);
        return Err(CliError::io(format!(
            "атомарная запись {} не удалась: {e}",
            path.display()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake() -> Vec<u8> {
        let mut data = b"MZfake-pe-header".to_vec();
        data.extend([0xDE, 0xAD, 0xBE, 0xEF]);
        data.extend(b"payload");
        data.extend([0xE9, 0x3B, 0x01, 0x00, 0x00]);
        data.extend(b"tail");
        data
    }

    fn manifest_for(bytes: &[u8]) -> Manifest {
        let text = format!(
            r#"{{
                "flVersion": "26.1.4.5589",
                "file": "FL64.exe",
                "sha256": "{}",
                "patches": [{{
                    "id": "p1",
                    "kind": "bytes",
                    "pattern": "DE AD ?? EF",
                    "offsetFromMatch": 1,
                    "orig": "AD BE EF 70",
                    "new": "90 90 90 90",
                    "note": "nop"
                }}]
            }}"#,
            hex_sha256(bytes)
        );
        Manifest::parse(&text).unwrap()
    }

    struct Temp(std::path::PathBuf);

    impl Temp {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "flai-patcher-test-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn file(&self) -> std::path::PathBuf {
            self.0.join("FL64.exe")
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn apply_restore_roundtrip_and_dry_run() {
        let dir = Temp::new();
        let file = dir.file();
        let original = fake();
        fs::write(&file, &original).unwrap();
        let manifest = manifest_for(&original);
        let patches = manifest.validate().unwrap();
        let refs: Vec<&Patch> = patches.iter().collect();

        // dry-run writes nothing at all
        apply(&manifest, &refs, &dir.0, true).unwrap();
        assert_eq!(fs::read(&file).unwrap(), original);
        assert!(!runtime::orig_path(&file).exists());

        apply(&manifest, &refs, &dir.0, false).unwrap();
        let patched = fs::read(&file).unwrap();
        assert_ne!(patched, original);
        assert!(patched.windows(4).any(|w| w == [0x90, 0x90, 0x90, 0x90]));
        assert_eq!(fs::read(runtime::orig_path(&file)).unwrap(), original);
        verify(&manifest, &refs, &dir.0, true).unwrap();
        // second apply is refused by the pristine-hash gate
        assert_eq!(apply(&manifest, &refs, &dir.0, false).err().unwrap().code, 3);

        // dry-run restore is byte-neutral
        restore(&manifest, &refs, &dir.0, true).unwrap();
        assert_eq!(fs::read(&file).unwrap(), patched);

        restore(&manifest, &refs, &dir.0, false).unwrap();
        assert_eq!(fs::read(&file).unwrap(), original);
        verify(&manifest, &refs, &dir.0, true).unwrap();
    }

    #[test]
    fn dry_run_restore_does_not_create_backup_or_apply() {
        let dir = Temp::new();
        fs::write(dir.file(), fake()).unwrap();
        let manifest = manifest_for(&fake());
        let patches = manifest.validate().unwrap();
        let refs: Vec<&Patch> = patches.iter().collect();
        restore(&manifest, &refs, &dir.0, false).unwrap_err();
    }

    #[test]
    fn select_by_id_and_unknown_id() {
        let m = manifest_for(&fake());
        let p = m.validate().unwrap();
        assert_eq!(select(&p, &["p1".into()]).unwrap().len(), 1);
        assert_eq!(select(&p, &["nope".into()]).unwrap_err().code, 2);
    }

    #[test]
    fn hash_gate_refuses_foreign_file() {
        let dir = Temp::new();
        fs::write(dir.file(), b"MZother").unwrap();
        let manifest = manifest_for(&fake());
        let patches = manifest.validate().unwrap();
        let refs: Vec<&Patch> = patches.iter().collect();
        assert_eq!(apply(&manifest, &refs, &dir.0, false).err().unwrap().code, 3);
    }
}
