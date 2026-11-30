//! In-memory patching of a running FL Studio process.
//!
//! Nothing is written to disk here: the on-disk image keeps its Authenticode
//! signature. Disk `verify` gates still apply, using the executable image path
//! of the target process.

use std::path::{Path, PathBuf};
use std::slice;

use winapi::shared::basetsd::SIZE_T;
use winapi::shared::minwindef::{DWORD, FALSE, LPVOID};
use winapi::um::errhandlingapi::GetLastError;
use winapi::um::handleapi::{CloseHandle, INVALID_HANDLE_VALUE};
use winapi::um::memoryapi::{ReadProcessMemory, VirtualProtectEx, WriteProcessMemory};
use winapi::um::processthreadsapi::{FlushInstructionCache, OpenProcess};
use winapi::um::wow64apiset::IsWow64Process;
use winapi::um::tlhelp32::{
    CreateToolhelp32Snapshot, Module32FirstW, Module32NextW, Process32FirstW, Process32NextW,
    MODULEENTRY32W, PROCESSENTRY32W, TH32CS_SNAPMODULE, TH32CS_SNAPMODULE32, TH32CS_SNAPPROCESS,
};
use winapi::um::winbase::QueryFullProcessImageNameW;
use winapi::um::winnt::{
    HANDLE, PAGE_EXECUTE_READWRITE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_OPERATION,
    PROCESS_VM_READ, PROCESS_VM_WRITE,
};
use winapi::um::winver::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};

use crate::manifest::{hex_sha256, normalize_sha256, version_matches, Manifest, Patch};
use crate::scan::{Pattern, ScanError};
use crate::CliError;

const CHUNK: usize = 4 * 1024 * 1024;
const PAGE: usize = 4096;

pub fn run(
    manifest: &Manifest,
    patches: &[&Patch],
    pid: Option<u32>,
    dry_run: bool,
) -> Result<(), CliError> {
    let handle_owner = Target::open(pid)?;
    let target = &handle_owner;

    let process_exe = target
        .exe_path()
        .ok_or_else(|| CliError::runtime("не удалось получить путь FL64.exe процесса"))?;
    let process_name = process_exe
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_string();
    if !process_name.eq_ignore_ascii_case("FL64.exe") {
        return Err(CliError::runtime(format!(
            "процесс {} — не FL64.exe",
            process_exe.display()
        )));
    }
    // The manifest may target the process image or a DLL loaded into it
    // (FLEngine_x64.dll). Resolve the loaded module by name and gate the
    // module's own path/hash/version.
    let (base, size) = target.module(&manifest.file)?;
    let exe = target
        .module_path(&manifest.file)?
        .ok_or_else(|| CliError::runtime(format!("модуль {} не найден в процессе", manifest.file)))?;

    if target.is_wow64() {
        return Err(CliError::runtime(
            "FL64.exe работает под WOW64 (32-битный процесс) — runtime-патч рассчитан на x64.",
        ));
    }

    let disk = std::fs::read(&exe)
        .map_err(|e| CliError::runtime(format!("не удалось прочитать {}: {e}", exe.display())))?;
    let actual_version = file_version(&process_exe)?;
    gate_version(manifest, &actual_version)?;

    let disk_hash = hex_sha256(&disk);
    let pristine = disk_hash == normalize_sha256(&manifest.sha256);
    if !pristine {
        let backup = orig_path(&exe);
        let backup_ok = std::fs::read(&backup)
            .map(|b| hex_sha256(&b) == normalize_sha256(&manifest.sha256))
            .unwrap_or(false);
        if !backup_ok {
            return Err(CliError::gate(format!(
                "SHA-256 не совпадает: манифест {}, файл {disk_hash}. Это другая сборка FL.",
                normalize_sha256(&manifest.sha256)
            )));
        }
    }

    let mut memory = target.read_module(base, size)?;

    let mut plans = Vec::with_capacity(patches.len());
    for patch in patches {
        let patch = *patch;
        match patch.pattern.find_unique(&memory) {
            Ok(hit) => {
                let at = hit + patch.offset;
                if at + patch.orig.len() > memory.len() {
                    return Err(CliError::pattern(format!(
                        "{}: offsetFromMatch выводит за пределы модуля",
                        patch.id
                    )));
                }
                let current = &memory[at..at + patch.orig.len()];
                if current == patch.orig.as_slice() {
                    plans.push((patch, hit));
                } else if current == patch.new.as_slice() {
                    println!("[уже] {} — память уже содержит new", patch.id);
                } else {
                    return Err(CliError::gate(format!(
                        "{}: байты orig не совпали по адресу {:#X}",
                        patch.id,
                        base + at
                    )));
                }
            }
            Err(ScanError::Ambiguous(all)) => {
                return Err(CliError::pattern(ambiguity(patch, &all)))
            }
            Err(ScanError::Missing) => {
                // Original bytes are gone: either already patched in memory or
                // an unexpected build.
                let literal = Pattern::literal(&patch.new);
                match literal.find_unique(&memory) {
                    Ok(hit) => {
                        let at = hit + patch.offset;
                        if at + patch.new.len() > memory.len() {
                            return Err(CliError::pattern(format!(
                                "{}: совпадение выходит за пределы модуля",
                                patch.id
                            )));
                        }
                        if &memory[at..at + patch.new.len()] == patch.new.as_slice() {
                            println!("[уже] {} — память уже содержит new", patch.id);
                        } else {
                            return Err(CliError::gate(format!(
                                "{}: паттерн не найден ни в исходном, ни в исправленном виде",
                                patch.id
                            )));
                        }
                    }
                    Err(ScanError::Ambiguous(all)) => {
                        return Err(CliError::pattern(ambiguity(patch, &all)))
                    }
                    Err(ScanError::Missing) => {
                        return Err(CliError::pattern(format!(
                            "{}: паттерн не найден в памяти модуля",
                            patch.id
                        )))
                    }
                }
            }
        }
    }

    if plans.is_empty() {
        println!("Все выбранные патчи уже применены в памяти.");
        return Ok(());
    }

    for (patch, hit) in &plans {
        let at = hit + patch.offset;
        println!(
            "{} патч {} @ RVA {:#X} (VA {:#X})",
            if dry_run { "проверка:" } else { "применяю" },
            patch.id,
            at,
            base + at
        );
        print_diff(at, &patch.orig, &patch.new);
        if dry_run {
            continue;
        }
        target.write(base + at, &patch.new)?;
        memory[at..at + patch.new.len()].copy_from_slice(&patch.new);
    }

    if dry_run {
        println!("--dry-run: память и диск не изменены.");
    } else {
        target.flush(base, size)?;
        println!("Применено патчей: {}. Диск не изменён.", plans.len());
    }
    Ok(())
}

fn ambiguity(patch: &Patch, all: &[usize]) -> String {
    let list: Vec<String> = all.iter().take(8).map(|o| format!("{o:#X}")).collect();
    format!(
        "{}: шаблон неоднозначен, совпадений {}: {}",
        patch.id,
        all.len(),
        list.join(", ")
    )
}

fn gate_version(manifest: &Manifest, actual: &str) -> Result<(), CliError> {
    if version_matches(&manifest.fl_version, actual) {
        Ok(())
    } else {
        Err(CliError::gate(format!(
            "Версия FL не совпадает: манифест {}, установлено {actual}. Патч не применён.",
            manifest.fl_version
        )))
    }
}

pub fn orig_path(exe: &Path) -> PathBuf {
    let mut name = exe.file_name().unwrap_or_default().to_os_string();
    name.push(".orig");
    exe.with_file_name(name)
}

struct Target {
    handle: HANDLE,
    pid: u32,
}

impl Drop for Target {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.handle);
        }
    }
}

impl Target {
    fn open(pid: Option<u32>) -> Result<Self, CliError> {
        if let Some(pid) = pid {
                let handle = unsafe { OpenProcess(access(), FALSE, pid) };
                if handle.is_null() {
                    return Err(CliError::runtime(format!(
                        "не удалось открыть pid {pid} ({})",
                        last_error()
                    )));
                }
                let target = Self { handle, pid };
                let name = target.exe_path().and_then(|p| p.file_name().map(|n| n.to_os_string()));
                if !name
                    .as_deref()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.eq_ignore_ascii_case("FL64.exe"))
                {
                    return Err(CliError::runtime(format!("pid {pid} — не FL64.exe")));
                }
                return Ok(target);
        }

        let pids = find_processes()?;
        match pids.as_slice() {
            [] => Err(CliError::runtime(
                "FL Studio не запущен. Запустите FL64.exe и повторите.",
            )),
            [only] => {
                let handle = unsafe { OpenProcess(access(), FALSE, *only) };
                if handle.is_null() {
                    return Err(CliError::runtime(format!(
                        "не удалось открыть FL64.exe pid {only} ({}) — нужны права администратора?",
                        last_error()
                    )));
                }
                Ok(Self { handle, pid: *only })
            }
            many => Err(CliError::runtime(format!(
                "запущено несколько экземпляров FL64.exe ({}). Укажите --pid.",
                many.iter()
                    .map(|p| p.to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            ))),
        }
    }

    fn exe_path(&self) -> Option<PathBuf> {
        let mut buf = vec![0u16; 32768];
        let mut len = buf.len() as DWORD;
        let ok = unsafe {
            QueryFullProcessImageNameW(self.handle, 0, buf.as_mut_ptr(), &mut len)
        };
        if ok == 0 {
            return None;
        }
        Some(PathBuf::from(String::from_utf16_lossy(&buf[..len as usize])))
    }

    fn is_wow64(&self) -> bool {
        let mut flag = 0i32;
        let ok = unsafe { IsWow64Process(self.handle, &mut flag) };
        ok != 0 && flag != 0
    }

    fn module(&self, name: &str) -> Result<(usize, usize), CliError> {
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, self.pid);
            if snap == INVALID_HANDLE_VALUE {
                return Err(CliError::runtime(format!(
                    "снимок модулей процесса не удался ({})",
                    last_error()
                )));
            }
            let guard = Snapshot(snap);
            let mut entry: MODULEENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<MODULEENTRY32W>() as DWORD;
            let mut ok = Module32FirstW(guard.0, &mut entry);
            while ok != 0 {
                let module = wide_to_string(&entry.szModule);
                if module.eq_ignore_ascii_case(name) {
                    let base = entry.modBaseAddr as usize;
                    let size = entry.modBaseSize as usize;
                    if base != 0 && size != 0 {
                        return Ok((base, size));
                    }
                }
                ok = Module32NextW(guard.0, &mut entry);
            }
            Err(CliError::runtime(format!(
                "модуль {name} не найден в процессе {}",
                self.pid
            )))
        }
    }

    fn module_path(&self, name: &str) -> Result<Option<PathBuf>, CliError> {
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, self.pid);
            if snap == INVALID_HANDLE_VALUE {
                return Err(CliError::runtime(format!(
                    "снимок модулей процесса не удался ({})",
                    last_error()
                )));
            }
            let guard = Snapshot(snap);
            let mut entry: MODULEENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<MODULEENTRY32W>() as DWORD;
            let mut ok = Module32FirstW(guard.0, &mut entry);
            while ok != 0 {
                if wide_to_string(&entry.szModule).eq_ignore_ascii_case(name) {
                    return Ok(Some(PathBuf::from(wide_to_string(&entry.szExePath))));
                }
                ok = Module32NextW(guard.0, &mut entry);
            }
            Ok(None)
        }
    }

    fn read_module(&self, base: usize, size: usize) -> Result<Vec<u8>, CliError> {
        let mut buf = vec![0u8; size];
        let mut done = 0usize;
        while done < size {
            let want = CHUNK.min(size - done);
            let mut read: SIZE_T = 0;
            let ok = unsafe {
                ReadProcessMemory(
                    self.handle,
                    (base + done) as *const _,
                    buf[done..].as_mut_ptr() as *mut _,
                    want,
                    &mut read,
                )
            };
            if ok == 0 || read == 0 {
                return Err(CliError::runtime(format!(
                    "чтение памяти по {:#X} не удалось ({})",
                    base + done,
                    last_error()
                )));
            }
            done += read;
        }
        Ok(buf)
    }

    fn write(&self, address: usize, bytes: &[u8]) -> Result<(), CliError> {
        let start = address & !(PAGE - 1);
        let end = (address + bytes.len() + PAGE - 1) & !(PAGE - 1);
        let mut old = 0u32;
        let ok = unsafe {
            VirtualProtectEx(
                self.handle,
                start as *mut _,
                end - start,
                PAGE_EXECUTE_READWRITE,
                &mut old,
            )
        };
        if ok == 0 {
            return Err(CliError::runtime(format!(
                "VirtualProtectEx по {start:#X} не удался ({})",
                last_error()
            )));
        }

        let mut written: SIZE_T = 0;
        let ok = unsafe {
            WriteProcessMemory(
                self.handle,
                address as *mut _,
                bytes.as_ptr() as *const _,
                bytes.len(),
                &mut written,
            )
        };
        let mut restored = 0u32;
        unsafe {
            VirtualProtectEx(
                self.handle,
                start as *mut _,
                end - start,
                old,
                &mut restored,
            );
        }
        if ok == 0 || written != bytes.len() {
            return Err(CliError::runtime(format!(
                "WriteProcessMemory по {address:#X} не удался ({})",
                last_error()
            )));
        }
        Ok(())
    }

    fn flush(&self, base: usize, size: usize) -> Result<(), CliError> {
        let ok = unsafe { FlushInstructionCache(self.handle, base as *const _, size) };
        if ok == 0 {
            return Err(CliError::runtime(format!(
                "FlushInstructionCache не удался ({})",
                last_error()
            )));
        }
        Ok(())
    }
}

struct Snapshot(HANDLE);

impl Drop for Snapshot {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn access() -> DWORD {
    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_VM_OPERATION
}

fn find_processes() -> Result<Vec<u32>, CliError> {
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return Err(CliError::runtime(format!(
                "снимок процессов не удался ({})",
                last_error()
            )));
        }
        let guard = Snapshot(snap);
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as DWORD;
        let mut ok = Process32FirstW(guard.0, &mut entry);
        let mut out = Vec::new();
        while ok != 0 {
            if wide_to_string(&entry.szExeFile).eq_ignore_ascii_case("FL64.exe") {
                out.push(entry.th32ProcessID);
            }
            ok = Process32NextW(guard.0, &mut entry);
        }
        Ok(out)
    }
}

fn wide_to_string(buf: &[u16]) -> String {
    let len = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

fn last_error() -> String {
    unsafe { GetLastError() }.to_string()
}

fn wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    let mut out: Vec<u16> = path.as_os_str().encode_wide().collect();
    out.push(0);
    out
}

/// Full `a.b.c.d` version from VS_FIXEDFILEINFO. The string fields only hold
/// `26.1.4`, while the build number lives in the fixed block.
fn fixed_version(data: &[u8]) -> Option<String> {
    let query: Vec<u16> = "\\\0".encode_utf16().collect();
    let mut ptr: LPVOID = std::ptr::null_mut();
    let mut len: u32 = 0;
    let ok = unsafe {
        VerQueryValueW(
            data.as_ptr() as *const _,
            query.as_ptr(),
            &mut ptr,
            &mut len,
        )
    };
    if ok == 0 || ptr.is_null() || len < 24 {
        return None;
    }
    let words = unsafe { slice::from_raw_parts(ptr as *const u32, 6) };
    if words[0] != 0xFEEF_04BD {
        return None;
    }
    let (ms, ls) = if words[4] != 0 || words[5] != 0 {
        (words[4], words[5])
    } else {
        (words[2], words[3])
    };
    let text = format!(
        "{}.{}.{}.{}",
        ms >> 16,
        ms & 0xFFFF,
        ls >> 16,
        ls & 0xFFFF
    );
    (text != "0.0.0.0").then_some(text)
}

pub(crate) fn file_version(path: &Path) -> Result<String, CliError> {
    let path = wide(path);
    let mut handle: DWORD = 0;
    let size = unsafe { GetFileVersionInfoSizeW(path.as_ptr(), &mut handle) };
    if size == 0 {
        return Err(CliError::runtime(format!(
            "нет versioninfo у файла ({})",
            last_error()
        )));
    }
    let mut data = vec![0u8; size as usize];
    let ok = unsafe {
        GetFileVersionInfoW(path.as_ptr(), 0, size, data.as_mut_ptr() as *mut _)
    };
    if ok == 0 {
        return Err(CliError::runtime(format!(
            "versioninfo не прочитан ({})",
            last_error()
        )));
    }

    let translation_query: Vec<u16> = "\\VarFileInfo\\Translation\0".encode_utf16().collect();
    let mut ptr: LPVOID = std::ptr::null_mut();
    let mut len: u32 = 0;
    let ok = unsafe {
        VerQueryValueW(
            data.as_ptr() as *const _,
            translation_query.as_ptr(),
            &mut ptr,
            &mut len,
        )
    };
    if ok == 0 || len < 4 || ptr.is_null() {
        return Err(CliError::runtime("в versioninfo нет таблицы перевода"));
    }
    let pair = unsafe { slice::from_raw_parts(ptr as *const u16, 2) };
    let (lang, codepage) = (pair[0], pair[1]);
    if let Some(fixed) = fixed_version(&data) {
        return Ok(fixed);
    }

    let mut version = String::new();
    for field in ["ProductVersion", "FileVersion"] {
        let query: Vec<u16> = format!("\\StringFileInfo\\{lang:04x}{codepage:04x}\\{field}\0")
            .encode_utf16()
            .collect();
        let mut ptr: LPVOID = std::ptr::null_mut();
        let mut len: u32 = 0;
        let ok = unsafe {
            VerQueryValueW(
                data.as_ptr() as *const _,
                query.as_ptr(),
                &mut ptr,
                &mut len,
            )
        };
        if ok != 0 && !ptr.is_null() && len > 0 {
            let text = unsafe { slice::from_raw_parts(ptr as *const u16, (len as usize) / 2) };
            version = wide_to_string(text);
            if !version.trim().is_empty() {
                break;
            }
        }
    }
    if version.trim().is_empty() {
        return Err(CliError::runtime(
            "versioninfo не содержит ProductVersion/FileVersion",
        ));
    }
    Ok(version.trim().to_string())
}

fn print_diff(offset: usize, orig: &[u8], new: &[u8]) {
    let old: Vec<String> = orig.iter().map(|b| format!("{b:02X}")).collect();
    let fresh: Vec<String> = new.iter().map(|b| format!("{b:02X}")).collect();
    println!("  {offset:#010X}  {}  ->  {}", old.join(" "), fresh.join(" "));
}
