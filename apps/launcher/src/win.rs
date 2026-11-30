//! Thin, safe-ish wrappers over the Win32 calls the launcher needs.

use std::ffi::{OsStr, OsString};
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::Path;

use winapi::shared::minwindef::{DWORD, FALSE, LPARAM, TRUE, UINT};
use winapi::shared::ntdef::{HANDLE, NULL};
use winapi::shared::windef::HWND;
use winapi::um::errhandlingapi::GetLastError;
use winapi::um::handleapi::{CloseHandle, INVALID_HANDLE_VALUE};
use winapi::um::jobapi2::{AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject};
use winapi::um::processthreadsapi::{
    CreateProcessW, OpenProcess, PROCESS_INFORMATION, STARTUPINFOW,
    TerminateProcess,
};
use winapi::um::synchapi::{CreateMutexW, WaitForSingleObject};
use winapi::um::tlhelp32::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use winapi::um::consoleapi::SetConsoleCtrlHandler;
use winapi::shared::winerror::ERROR_ALREADY_EXISTS;
use winapi::um::processenv::{FreeEnvironmentStringsW, GetEnvironmentStringsW};
use winapi::um::winbase::{
    FormatMessageW, CREATE_NEW_PROCESS_GROUP, CREATE_UNICODE_ENVIRONMENT,
    FORMAT_MESSAGE_FROM_SYSTEM, FORMAT_MESSAGE_IGNORE_INSERTS,
};
use winapi::um::winnt::{
    JobObjectExtendedLimitInformation, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    SYNCHRONIZE,
};
use winapi::um::winuser::{
    EnumWindows, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, PostMessageW,
    SetForegroundWindow, WM_SYSKEYDOWN, WM_SYSKEYUP, VK_F1,
};
use winapi::um::winver::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};

const MUTEX_NAME: &str = "Global\\FLAI_FL";
const MUTEX_FALLBACK: &str = "Local\\FLAI_FL";

pub fn wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

pub fn format_error(code: DWORD) -> String {
    let mut buf = [0u16; 512];
    let n = unsafe {
        FormatMessageW(
            FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
            NULL,
            code,
            0,
            buf.as_mut_ptr(),
            buf.len() as DWORD,
            NULL as *mut _,
        )
    };
    if n == 0 {
        return format!("код {code}");
    }
    String::from_utf16_lossy(&buf[..n as usize]).trim().to_string()
}

// ---------------------------------------------------------------- processes

pub fn is_process_alive(pid: u32) -> bool {
    unsafe {
        let h = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if h.is_null() {
            return false;
        }
        let alive = WaitForSingleObject(h, 0) != winapi::um::winbase::WAIT_OBJECT_0;
        CloseHandle(h);
        alive
    }
}

/// Names of all running processes, as `(pid, exe_name)`.
pub fn process_list() -> Vec<(u32, String)> {
    let mut out = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut entry: PROCESSENTRY32W = zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as DWORD;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name: String = OsString::from_wide(&entry.szExeFile[..end])
                    .to_string_lossy()
                    .into();
                out.push((entry.th32ProcessID, name));
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
    }
    out
}

pub fn find_processes(exe_name: &str) -> Vec<u32> {
    process_list()
        .into_iter()
        .filter(|(_, name)| name.eq_ignore_ascii_case(exe_name))
        .map(|(pid, _)| pid)
        .collect()
}

pub fn terminate(pid: u32) -> bool {
    unsafe {
        let h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pid);
        if h.is_null() {
            return false;
        }
        let ok = TerminateProcess(h, 0) != 0;
        CloseHandle(h);
        ok
    }
}

// ------------------------------------------------------------------ children

pub struct Process {
    pub pid: u32,
    pub handle: HANDLE,
}

impl Process {
    pub fn wait(&self) {
        unsafe {
            WaitForSingleObject(self.handle, winapi::um::winbase::INFINITE);
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }
}

pub struct Job(HANDLE);

impl Job {
    pub fn new_kill_on_close() -> Option<Job> {
        unsafe {
            let job = CreateJobObjectW(NULL as *mut _, NULL as *const u16);
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &mut info as *mut _ as *mut _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as DWORD,
            );
            if ok == 0 {
                CloseHandle(job);
                return None;
            }
            Some(Job(job))
        }
    }

    pub fn assign(&self, process: HANDLE) -> bool {
        unsafe { AssignProcessToJobObject(self.0, process) != 0 }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn build_command_line(app: &Path, args: Option<&OsStr>) -> Vec<u16> {
    let mut line = Vec::new();
    line.push(b'"' as u16);
    line.extend(app.as_os_str().encode_wide());
    line.push(b'"' as u16);
    if let Some(a) = args {
        line.push(b' ' as u16);
        line.extend(a.encode_wide());
    }
    line.push(0);
    line
}

/// Spawn `app` fully detached (own process group, no console) with `env_block`.
pub fn spawn_detached(
    app: &Path,
    args: Option<&OsStr>,
    cwd: &Path,
    env_block: &mut [u16],
) -> Result<Process, String> {
    let mut app_w = wide(&app.to_string_lossy());
    let mut cmd = build_command_line(app, args);
    let mut cwd_w = wide(&cwd.to_string_lossy());
    unsafe {
        let mut si: STARTUPINFOW = zeroed();
        si.cb = size_of::<STARTUPINFOW>() as DWORD;
        let mut pi: PROCESS_INFORMATION = zeroed();
        let flags = CREATE_UNICODE_ENVIRONMENT | CREATE_NEW_PROCESS_GROUP;
        let ok = CreateProcessW(
            app_w.as_mut_ptr(),
            cmd.as_mut_ptr(),
            NULL as *mut _,
            NULL as *mut _,
            FALSE,
            flags,
            env_block.as_mut_ptr() as *mut _,
            cwd_w.as_mut_ptr(),
            &mut si,
            &mut pi,
        );
        if ok == 0 {
            return Err(format_error(GetLastError()));
        }
        CloseHandle(pi.hThread);
        Ok(Process { pid: pi.dwProcessId, handle: pi.hProcess })
    }
}

// ------------------------------------------------------------------- windows

struct Finder {
    pid: u32,
    best: HWND,
    best_named: HWND,
}

unsafe extern "system" fn enum_window(hwnd: HWND, lparam: LPARAM) -> i32 {
    let f = &mut *(lparam as *mut Finder);
    if IsWindowVisible(hwnd) == 0 {
        return TRUE;
    }
    let mut pid: DWORD = 0;
    GetWindowThreadProcessId(hwnd, &mut pid);
    if pid != f.pid {
        return TRUE;
    }
    if f.best.is_null() {
        f.best = hwnd;
    }
    let mut buf = [0u16; 512];
    let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
    if n > 0 {
        let title = String::from_utf16_lossy(&buf[..n as usize]);
        if title.to_ascii_lowercase().contains("fl studio") {
            f.best_named = hwnd;
            return FALSE;
        }
    }
    TRUE
}

pub fn find_main_window(pid: u32) -> Option<HWND> {
    let mut f = Finder { pid, best: NULL as HWND, best_named: NULL as HWND };
    unsafe {
        EnumWindows(Some(enum_window), &mut f as *mut _ as LPARAM);
    }
    let hwnd = if !f.best_named.is_null() { f.best_named } else { f.best };
    if hwnd.is_null() {
        None
    } else {
        Some(hwnd)
    }
}

pub fn focus_window(hwnd: HWND) {
    unsafe {
        SetForegroundWindow(hwnd);
    }
}

/// Send the FL hotkey that opens the Gopher panel (F1 as a system key).
pub fn post_f1(hwnd: HWND) -> bool {
    unsafe {
        let down = PostMessageW(hwnd, WM_SYSKEYDOWN, VK_F1 as usize, 0x203B_0001_isize);
        std::thread::sleep(std::time::Duration::from_millis(40));
        let up = PostMessageW(hwnd, WM_SYSKEYUP, VK_F1 as usize, 0xC000_0001_u32 as isize);
        down != 0 && up != 0
    }
}

// ------------------------------------------------------------------- version

#[repr(C)]
#[derive(Clone, Copy)]
#[allow(non_snake_case)]
struct FixedFileInfo {
    dwSignature: DWORD,
    dwStrucVersion: DWORD,
    dwFileVersionMS: DWORD,
    dwFileVersionLS: DWORD,
    dwProductVersionMS: DWORD,
    dwProductVersionLS: DWORD,
    dwFileFlagsMask: DWORD,
    dwFileFlags: DWORD,
    dwFileOS: DWORD,
    dwFileType: DWORD,
    dwFileSubtype: DWORD,
    dwFileDateMS: DWORD,
    dwFileDateLS: DWORD,
}

pub struct Version {
    pub ms: u32,
    pub ls: u32,
}

impl Version {
    pub fn major(&self) -> u16 {
        (self.ms >> 16) as u16
    }
    pub fn minor(&self) -> u16 {
        self.ms as u16
    }
    pub fn build(&self) -> u16 {
        (self.ls >> 16) as u16
    }
    pub fn revision(&self) -> u16 {
        self.ls as u16
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}.{}", self.major(), self.minor(), self.build(), self.revision())
    }
}

pub fn read_file_version(path: &Path) -> Result<Version, String> {
    let w = wide(&path.to_string_lossy());
    unsafe {
        let mut dummy: DWORD = 0;
        let size = GetFileVersionInfoSizeW(w.as_ptr(), &mut dummy);
        if size == 0 {
            return Err(format!("нет данных о версии: {}", format_error(GetLastError())));
        }
        let mut buf = vec![0u8; size as usize];
        if GetFileVersionInfoW(w.as_ptr(), 0, size, buf.as_mut_ptr() as *mut _) == 0 {
            return Err(format!("не читается versioninfo: {}", format_error(GetLastError())));
        }
        let mut ptr: winapi::shared::minwindef::LPVOID = std::ptr::null_mut();
        let mut len: UINT = 0;
        let root = wide("\\");
        if VerQueryValueW(buf.as_ptr() as *const _, root.as_ptr(), &mut ptr, &mut len) == 0
            || ptr.is_null()
            || (len as usize) < size_of::<FixedFileInfo>()
        {
            return Err("в versioninfo нет fixed-блока".to_string());
        }
        let fixed = *(ptr as *const FixedFileInfo);
        if fixed.dwSignature != 0xFEEF04BD {
            return Err("некорректная подпись versioninfo".to_string());
        }
        Ok(Version { ms: fixed.dwFileVersionMS, ls: fixed.dwFileVersionLS })
    }
}

// --------------------------------------------------------------------- misc

pub fn env_block() -> Vec<u16> {
    unsafe {
        let raw = GetEnvironmentStringsW();
        if raw.is_null() {
            return vec![0, 0];
        }
        let mut len = 0usize;
        while *raw.add(len) != 0 || *raw.add(len + 1) != 0 {
            len += 1;
            if len > 1 << 20 {
                break;
            }
        }
        let block = std::slice::from_raw_parts(raw, len + 2).to_vec();
        FreeEnvironmentStringsW(raw);
        block
    }
}

pub struct SingleInstance(HANDLE);

impl Drop for SingleInstance {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn create_mutex(name: &str) -> (HANDLE, bool) {
    let w = wide(name);
    unsafe {
        let h = CreateMutexW(NULL as *mut _, FALSE, w.as_ptr());
        if h.is_null() {
            return (h, false);
        }
        (h, GetLastError() == ERROR_ALREADY_EXISTS)
    }
}

pub fn acquire_single_instance() -> Result<SingleInstance, String> {
    let (h, existed) = create_mutex(MUTEX_NAME);
    let (h, existed) = if h.is_null() {
        create_mutex(MUTEX_FALLBACK)
    } else {
        (h, existed)
    };
    if h.is_null() {
        return Err(format!("не создаётся мьютекс: {}", format_error(unsafe { GetLastError() })));
    }
    if existed {
        unsafe {
            CloseHandle(h);
        }
        return Err("второй экземпляр".to_string());
    }
    Ok(SingleInstance(h))
}

pub type CtrlHandler = unsafe extern "system" fn(DWORD) -> i32;

pub fn set_ctrl_handler(handler: CtrlHandler) {
    unsafe {
        SetConsoleCtrlHandler(Some(handler), TRUE);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env_block;
    use std::time::Duration;

    #[test]
    fn spawn_passes_overridden_env_to_child() {
        let out = std::env::temp_dir().join(format!(
            "flai-env-{}.txt",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&out);
        let cmd = std::env::var_os("ComSpec").unwrap_or_else(|| OsString::from("cmd.exe"));
        let cmd = std::path::PathBuf::from(cmd);
        let args = OsString::from(format!("/c set > \"{}\"", out.display()));
        let mut env = env_block::build(&env_block(), &[("FLAI_PROBE", "yes")]);
        let cwd = std::env::temp_dir();
        let p = spawn_detached(&cmd, Some(&args), &cwd, &mut env).expect("spawn");
        p.wait();
        let text = std::fs::read_to_string(&out).expect("env dump");
        let _ = std::fs::remove_file(&out);
        assert!(text.to_ascii_uppercase().contains("FLAI_PROBE=YES"), "dump: {text}");
        std::thread::sleep(Duration::from_millis(50));
    }
}
