//! FLAI launcher.
//!
//! Starts FL Studio 2026 with a DevTools port, publishes the port for the CDP
//! client, keeps the Gopher panel open (F1 every 30 s until the target shows
//! up) and runs the local agent for as long as FL lives.

#![cfg_attr(not(debug_assertions), windows_subsystem = "console")]

mod args;
mod env_block;
mod state;
mod win;

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use winapi::shared::minwindef::{DWORD, TRUE};
use winapi::um::processthreadsapi::ExitProcess;

use args::{Cmd, Options};

const DEFAULT_FL_DIR: &str = r"C:\Program Files\Image-Line\FL Studio 2026";
const FL_EXE: &str = "FL64.exe";
const AGENT_SCRIPT: &str = r"apps\agent\dist\server.js";
const BRIDGE_SOURCE: &str = r"inject\fl-bridge.js";
const UI_SOURCE: &str = r"inject\ui\dist\ui.js";
const PATCH_MANIFEST: &str = r"patches\sandbox.json";
const PANEL_RETRY: Duration = Duration::from_secs(30);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(60);

const EXIT_OK: i32 = 0;
const EXIT_USAGE: i32 = 2;
const EXIT_VERSION: i32 = 3;
const EXIT_RUNNING: i32 = 4;
const EXIT_SPAWN: i32 = 5;

static LOG: OnceLock<Mutex<std::fs::File>> = OnceLock::new();
static AGENT_PID: AtomicU32 = AtomicU32::new(0);
static STOP: AtomicBool = AtomicBool::new(false);

fn main() {
    let cmd = match args::parse(std::env::args().skip(1)) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("flai-launcher: {e}");
            eprint!("{}", args::USAGE);
            std::process::exit(EXIT_USAGE);
        }
    };
    match cmd {
        Cmd::Help => {
            print!("{}", args::USAGE);
            std::process::exit(EXIT_OK);
        }
        Cmd::Status => {
            init_log();
            std::process::exit(status());
        }
        Cmd::Run(opts) => {
            init_log();
            win::set_ctrl_handler(on_ctrl);
            let code = run(opts);
            std::process::exit(code);
        }
    }
}

// ------------------------------------------------------------------ logging

fn init_log() {
    let dir = state::flai_dir();
    let _ = state::ensure_dir(&dir);
    let path = state::log_path();
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 2 * 1024 * 1024 {
            let _ = std::fs::rename(&path, path.with_extension("log.1"));
        }
    }
    if let Ok(file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = LOG.set(Mutex::new(file));
    }
}

fn now_text() -> String {
    let parts = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = parts.as_secs();
    let h = (secs / 3600) % 24;
    let m = (secs / 60) % 60;
    let s = secs % 60;
    format!("{h:02}:{m:02}:{s:02}")
}

fn log(msg: &str) {
    let line = format!("[{ts}] {msg}\n", ts = now_text());
    if let Some(lock) = LOG.get() {
        if let Ok(mut f) = lock.lock() {
            let _ = f.write_all(line.as_bytes());
            let _ = f.flush();
        }
    }
    eprintln!("[flai] {msg}");
}

fn log_file(msg: String) {
    if let Some(lock) = LOG.get() {
        if let Ok(mut f) = lock.lock() {
            let _ = f.write_all(msg.as_bytes());
        }
    }
}

// --------------------------------------------------------------------- HTTP

fn http_get(port: u16, path: &str, timeout: Duration) -> Option<(u16, String)> {
    let addr = format!("127.0.0.1:{port}");
    let mut stream = TcpStream::connect_timeout(&addr.parse().ok()?, timeout).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    stream.set_write_timeout(Some(timeout)).ok()?;
    let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).ok()?;
    let mut body = Vec::new();
    read_until_timeout(&mut stream, &mut body);
    if body.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(&body);
    let (head, rest) = text.split_once("\r\n\r\n")?;
    let code: u16 = head.split_whitespace().nth(1)?.parse().ok()?;
    let body = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        decode_chunked(rest)
    } else {
        rest.to_string()
    };
    Some((code, body))
}

/// Read whatever is available, treating a read timeout as end-of-response.
/// DevTools keeps connections alive, so `read_to_end` would time out and
/// throw away the bytes already received.
fn read_until_timeout(stream: &mut TcpStream, out: &mut Vec<u8>) {
    let mut buf = [0u8; 8192];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                out.extend_from_slice(&buf[..n]);
                if out.len() >= 1 << 20 {
                    break;
                }
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                break;
            }
            Err(_) => break,
        }
    }
}

fn decode_chunked(mut raw: &str) -> String {
    let mut out = String::new();
    while let Some((size_line, rest)) = raw.split_once("\r\n") {
        let Ok(size) = usize::from_str_radix(size_line.trim(), 16) else { break };
        if size == 0 {
            break;
        }
        let bytes = rest.as_bytes();
        if bytes.len() < size {
            out.push_str(rest);
            break;
        }
        out.push_str(&String::from_utf8_lossy(&bytes[..size]));
        raw = rest[size..].trim_start_matches("\r\n");
    }
    out
}

fn has_gopher_target(port: u16) -> bool {
    matches!(http_get(port, "/json/list", Duration::from_millis(800)),
        Some((200, body)) if body.contains("gopher-fls.image-line.com"))
}

fn health_ok(port: u16) -> bool {
    match http_get(port, "/health", Duration::from_millis(800)) {
        Some((200, body)) => {
            let compact: String = body.chars().filter(|c| !c.is_whitespace()).collect();
            compact.contains("\"ok\":true")
        }
        _ => false,
    }
}

// --------------------------------------------------------------------- paths

fn repo_root() -> PathBuf {
    if let Some(p) = std::env::var_os("FLAI_REPO") {
        return PathBuf::from(p);
    }
    if let Ok(exe) = std::env::current_exe() {
        for anc in exe.ancestors().skip(1).take(6) {
            if anc.join(BRIDGE_SOURCE).is_file() {
                return anc.to_path_buf();
            }
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(r"..\..")
}

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn resolve_fl_path(opts: &Options) -> Result<PathBuf, String> {
    let base = opts
        .fl_path
        .clone()
        .unwrap_or_else(|| PathBuf::from(DEFAULT_FL_DIR));
    let exe = if base.is_dir() || base.extension().is_none() {
        base.join(FL_EXE)
    } else {
        base
    };
    if !exe.is_file() {
        return Err(format!("FL64.exe не найден: {}", exe.display()));
    }
    Ok(exe)
}

fn validate_version(exe: &Path) -> Result<win::Version, String> {
    let v = win::read_file_version(exe)?;
    if v.major() != 26 || v.minor() != 1 {
        return Err(format!(
            "неподдерживаемая версия FL Studio {v} (нужна 26.1.*): {}",
            exe.display()
        ));
    }
    Ok(v)
}

fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("нет свободного порта: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    drop(listener);
    Ok(port)
}

fn pick_port(requested: Option<u16>) -> Result<u16, String> {
    match requested {
        None => free_port(),
        Some(p) => {
            let listener = TcpListener::bind(("127.0.0.1", p))
                .map_err(|e| format!("порт {p} занят: {e}"))?;
            drop(listener);
            Ok(p)
        }
    }
}

// --------------------------------------------------------------------- agent

fn find_node() -> OsString {
    if let Ok(out) = Command::new("where").arg("node").output() {
        if out.status.success() {
            if let Some(line) = String::from_utf8_lossy(&out.stdout).lines().next() {
                let line = line.trim();
                if !line.is_empty() {
                    return OsString::from(line);
                }
            }
        }
    }
    OsString::from("node")
}

type StderrTail = std::sync::Arc<Mutex<std::collections::VecDeque<String>>>;

fn pipe_logs(child: &mut Child, tail: &StderrTail) {
    if let Some(stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                log_file(format!("[agent] {line}\n"));
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        let tail = tail.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log_file(format!("[agent:err] {line}\n"));
                if let Ok(mut t) = tail.lock() {
                    t.push_back(line);
                    while t.len() > 20 {
                        t.pop_front();
                    }
                }
            }
        });
    }
}

struct Agent {
    child: Child,
    _job: Option<win::Job>,
}

fn spawn_agent(port: u16, repo: &Path, tail: &StderrTail) -> Result<Agent, String> {
    let script = repo.join(AGENT_SCRIPT);
    if !script.is_file() {
        return Err(format!("сервер агента не собран: {}", script.display()));
    }
    let node = find_node();
    let dir = state::flai_dir();
    state::ensure_dir(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    // A bridge.json from a previous run must not be mistaken for this one.
    state::remove_bridge(&dir);

    let mut child = Command::new(&node)
        .arg(&script)
        .current_dir(repo)
        .env("FLAI_CDP_PORT", port.to_string())
        .env("FLAI_HOME", &dir)
        .env("FLAI_BRIDGE_SOURCE", repo.join(BRIDGE_SOURCE))
        .env("FLAI_UI_SOURCE", repo.join(UI_SOURCE))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("agent: {e}"))?;

    pipe_logs(&mut child, tail);
    AGENT_PID.store(child.id(), Ordering::SeqCst);
    let job = win::Job::new_kill_on_close();
    if let Some(j) = &job {
        let raw = {
            use std::os::windows::io::AsRawHandle;
            child.as_raw_handle() as *mut _
        };
        if !j.assign(raw) {
            log("не удалось привязать агента к job-объекту");
        }
    }
    log(&format!("агент запущен (pid {})", child.id()));
    Ok(Agent { child, _job: job })
}

fn tail_text(tail: &StderrTail) -> String {
    tail.lock()
        .map(|t| t.iter().cloned().collect::<Vec<_>>().join(" | "))
        .unwrap_or_default()
}

/// The agent binds a port of its own and publishes it in bridge.json; wait for
/// that file, then for `/health` on the published port.
fn wait_health(agent: &mut Agent, dir: &Path, tail: &StderrTail) -> Result<(), String> {
    let start = Instant::now();
    let mut last_note = 0u64;
    while start.elapsed() < HEALTH_TIMEOUT {
        if let Ok(Some(status)) = agent.child.try_wait() {
            let extra = tail_text(tail);
            return Err(format!(
                "агент завершился с кодом {status}{}",
                if extra.is_empty() { String::new() } else { format!(": {extra}") }
            ));
        }
        if let Ok(bridge) = state::read_bridge(dir) {
            if health_ok(bridge.port) {
                log(&format!("агент: порт {}", bridge.port));
                return Ok(());
            }
        }
        let el = start.elapsed().as_secs();
        if el >= last_note + 5 {
            last_note = el;
            log(&format!("ожидаю bridge.json и /health агента… {el} с"));
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    let extra = tail_text(tail);
    Err(format!(
        "агент не поднялся за {} с{}",
        HEALTH_TIMEOUT.as_secs(),
        if extra.is_empty() { String::new() } else { format!(": {extra}") }
    ))
}

fn stop_agent() {
    let pid = AGENT_PID.swap(0, Ordering::SeqCst);
    if pid != 0 {
        win::terminate(pid);
        log(&format!("агент остановлен (pid {pid})"));
    }
}

// --------------------------------------------------------------------- panel

fn panel_loop(port: u16, fl_pid: u32, stop: std::sync::Arc<AtomicBool>) {
    let mut last_post: Option<Instant> = None;
    let mut reported_open = false;
    while !stop.load(Ordering::SeqCst) {
        if has_gopher_target(port) {
            if !reported_open {
                log("панель Gopher открыта");
                println!("FLAI: панель Gopher открыта.");
                reported_open = true;
            }
            std::thread::sleep(Duration::from_secs(3));
            continue;
        }
        if reported_open {
            log("панель Gopher закрыта — открываю снова");
            reported_open = false;
        }
        let due = last_post.is_none_or(|t| t.elapsed() >= PANEL_RETRY);
        if due {
            last_post = Some(Instant::now());
            match win::find_main_window(fl_pid) {
                Some(hwnd) => {
                    win::focus_window(hwnd);
                    if win::post_f1(hwnd) {
                        log("отправлен F1 в окно FL для открытия панели");
                    } else {
                        log("PostMessage F1 не доставлен");
                    }
                }
                None => log("главное окно FL не найдено"),
            }
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

// ------------------------------------------------------------------- patcher

fn run_patcher(fl_pid: u32, repo: &Path) {
    let manifest = repo.join(PATCH_MANIFEST);
    if !manifest.is_file() {
        log(&format!("манифест патчей не найден ({}), пропускаю", manifest.display()));
        return;
    }
    let dev_copy = repo.join(r"apps\patcher\target\release\flai-patcher.exe");
    let patcher = [exe_dir().join("flai-patcher.exe"), dev_copy]
        .into_iter()
        .find(|p| p.is_file());
    let Some(patcher) = patcher else {
        log("патчер не найден, пропускаю");
        return;
    };
    log("применяю runtime-патчи sandbox");
    let result = Command::new(&patcher)
        .arg("runtime")
        .arg("--manifest")
        .arg(&manifest)
        .arg("--pid")
        .arg(fl_pid.to_string())
        .stdin(Stdio::null())
        .output();
    match result {
        Ok(out) => {
            let text = format!(
                "патчер: код {}; stdout: {}; stderr: {}",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stdout).trim(),
                String::from_utf8_lossy(&out.stderr).trim()
            );
            log(&text);
        }
        Err(e) => log(&format!("патчер не запустился: {e}")),
    }
}

// -------------------------------------------------------------------- status

fn status() -> i32 {
    let dir = state::flai_dir();
    let file = state::cdp_path();
    let fl_running = win::find_processes(FL_EXE);

    println!("FLAI: состояние");
    println!("каталог: {}", dir.display());
    match state::read(&dir) {
        Ok(s) => {
            let target_alive = win::is_process_alive(s.pid);
            println!("cdp.json: порт {}, pid {}", s.port, s.pid);
            println!(
                "FL Studio: {}",
                if target_alive { format!("запущен (pid {})", s.pid) } else { "процесс из cdp.json не найден".to_string() }
            );
            if target_alive {
                let mut healthy = false;
                match state::read_bridge(&dir) {
                    Ok(bridge) => {
                        match http_get(bridge.port, "/health", Duration::from_millis(1200)) {
                            Some((200, body)) => {
                                healthy = true;
                                let v: serde_json::Value =
                                    serde_json::from_str(&body).unwrap_or_default();
                                let ver = v.get("version").and_then(|x| x.as_str()).unwrap_or("?");
                                let st = v.get("bridge").map(|b| b.to_string()).unwrap_or_default();
                                println!("агент: доступен, версия {ver}, мост {st}");
                            }
                            _ => {
                                println!("агент: не отвечает на порту {}", bridge.port);
                            }
                        }
                        if !bridge.token.is_empty() {
                            println!("bridge.json: порт {}, токен {}", bridge.port, bridge.token);
                        }
                    }
                    Err(e) => println!("агент: недоступен (bridge.json: {e})"),
                }
                println!(
                    "панель Gopher: {}",
                    if has_gopher_target(s.port) { "открыта" } else { "закрыта" }
                );
                println!("файл: {}", file.display());
                return if healthy { EXIT_OK } else { 1 };
            }
            println!("агент: недоступен");
            println!("файл: {}", file.display());
            1
        }
        Err(e) => {
            println!("cdp.json: {e}");
            if fl_running.is_empty() {
                println!("FL Studio: не запущен");
            } else {
                println!(
                    "FL Studio: запущен без лаунчера (pid {}), CDP недоступен — перезапусти через FLAI",
                    fl_running[0]
                );
            }
            println!("файл: {}", file.display());
            1
        }
    }
}

// ---------------------------------------------------------------------- focus

fn focus_existing() -> i32 {
    let fl: Vec<u32> = win::find_processes(FL_EXE);
    if fl.is_empty() {
        println!("FLAI: FL Studio не запущен.");
        return EXIT_RUNNING;
    }
    for pid in fl {
        if let Some(hwnd) = win::find_main_window(pid) {
            win::focus_window(hwnd);
            win::post_f1(hwnd);
            println!("FLAI: панель Gopher открыта в FL Studio (pid {pid}).");
            log(&format!("--focus: F1 отправлен в pid {pid}"));
            return EXIT_OK;
        }
    }
    println!("FLAI: окно FL Studio не найдено.");
    EXIT_RUNNING
}

// ------------------------------------------------------------------------ run

fn run(opts: Options) -> i32 {
    match run_inner(opts) {
        Ok(code) => code,
        Err((code, msg)) => {
            log(&msg);
            code
        }
    }
}

fn run_inner(opts: Options) -> Result<i32, (i32, String)> {
    let dir = state::flai_dir();
    if opts.focus {
        let fl = win::find_processes(FL_EXE);
        if !fl.is_empty() {
            let code = focus_existing();
            if code == EXIT_OK {
                return Ok(code);
            }
        }
    }

    let exe = resolve_fl_path(&opts).map_err(|e| (EXIT_VERSION, e))?;
    let version = validate_version(&exe).map_err(|e| (EXIT_VERSION, e))?;

    if !win::find_processes(FL_EXE).is_empty() {
        let msg = "FL Studio уже запущен. Закрой его и запусти FLAI снова (или --focus, чтобы открыть панель).";
        return Err((EXIT_RUNNING, msg.to_string()));
    }

    let _mutex = match win::acquire_single_instance() {
        Ok(m) => m,
        Err(_) => {
            let msg = "FLAI уже запущен (второй экземпляр). Используй --focus, чтобы открыть панель.";
            return Err((EXIT_RUNNING, msg.to_string()));
        }
    };

    // The mutex is held before second-instance state can change.
    if !win::find_processes(FL_EXE).is_empty() {
        let msg = "FL Studio уже запущен без CDP. Закрой его и повтори.";
        return Err((EXIT_RUNNING, msg.to_string()));
    }

    let port = pick_port(opts.port).map_err(|e| (EXIT_USAGE, e))?;
    log(&format!("FL Studio {version}: {}", exe.display()));
    log(&format!("CDP-порт: {port}"));

    let repo = repo_root();
    let install_dir = exe.parent().unwrap_or(Path::new(".")).to_path_buf();
    let mut env = env_block::build(
        &win::env_block(),
        &[(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            &format!("--remote-debugging-port={port} --remote-allow-origins=*"),
        )],
    );

    println!("FLAI: запускаю FL Studio (CDP 127.0.0.1:{port})…");
    let fl = win::spawn_detached(&exe, None, &install_dir, &mut env)
        .map_err(|e| (EXIT_SPAWN, format!("FL Studio не запустился: {e}")))?;
    let fl_pid = fl.pid;
    log(&format!("FL Studio запущен (pid {fl_pid})"));

    state::write(&dir, state::CdpState { port, pid: fl_pid })
        .map_err(|e| (EXIT_SPAWN, format!("не записан cdp.json: {e}")))?;
    log(&format!("cdp.json: {}", state::cdp_path().display()));

    let stop = std::sync::Arc::new(AtomicBool::new(false));
    let panel = {
        let stop = stop.clone();
        std::thread::spawn(move || panel_loop(port, fl_pid, stop))
    };

    if opts.patch {
        let repo = repo.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(3));
            run_patcher(fl_pid, &repo);
        });
    }

    let mut agent = if opts.no_agent {
        println!("FLAI: агент отключён (--no-agent).");
        None
    } else {
        println!("FLAI: запускаю агент…");
        let tail: StderrTail = std::sync::Arc::new(Mutex::new(std::collections::VecDeque::new()));
        let mut a = match spawn_agent(port, &repo, &tail) {
            Ok(a) => a,
            Err(e) => {
                stop.store(true, Ordering::SeqCst);
                win::terminate(fl_pid);
                state::remove_if_ours(&dir, fl_pid);
                return Err((EXIT_SPAWN, e));
            }
        };
        match wait_health(&mut a, &dir, &tail) {
            Ok(()) => {
                let agent_port = state::read_bridge(&dir).map(|b| b.port).unwrap_or(port);
                println!("FLAI: агент готов на http://127.0.0.1:{agent_port}");
                log("агент готов");
                Some(a)
            }
            Err(e) => {
                let _ = a.child.kill();
                stop.store(true, Ordering::SeqCst);
                win::terminate(fl_pid);
                state::remove_if_ours(&dir, fl_pid);
                return Err((EXIT_SPAWN, e));
            }
        }
    };

    println!("FLAI: FL Studio работает (pid {fl_pid}). Ожидаю панель Gopher…");
    fl.wait();

    stop.store(true, Ordering::SeqCst);
    let _ = panel.join();
    if let Some(a) = agent.as_mut() {
        let _ = a.child.kill();
        let _ = a.child.wait();
    }
    stop_agent();
    state::remove_if_ours(&dir, fl_pid);
    state::remove_bridge(&dir);
    log("FL Studio закрыт, лаунчер завершён");
    println!("FLAI: FL Studio закрыт, лаунчер завершён.");
    Ok(EXIT_OK)
}

unsafe extern "system" fn on_ctrl(_kind: DWORD) -> i32 {
    STOP.store(true, Ordering::SeqCst);
    stop_agent();
    let dir = state::flai_dir();
    if let Ok(s) = state::read(&dir) {
        state::remove_if_ours(&dir, s.pid);
    }
    state::remove_bridge(&dir);
    log("получен сигнал завершения");
    ExitProcess(0);
    TRUE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_chunked_body() {
        let raw = "c\r\n{\"ok\":true,}\r\n2\r\n\r\n\r\n0\r\n\r\n";
        assert_eq!(decode_chunked(raw), "{\"ok\":true,}\r\n");
        assert_eq!(decode_chunked("7\r\n{\"a\":1}\r\n0\r\n\r\n"), "{\"a\":1}");
        assert_eq!(decode_chunked("garbage\r\nxx"), "");
        assert_eq!(decode_chunked("2\r\nab\r\n0\r\n\r\n"), "ab");
    }

    #[test]
    fn http_get_keeps_body_when_server_keeps_socket_open() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            sock.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n[{\"url\":\"https://gopher-fls.image-line.com/\"}]",
            )
            .unwrap();
            std::thread::sleep(Duration::from_secs(2));
        });
        let (code, body) = http_get(port, "/json/list", Duration::from_millis(300)).unwrap();
        assert_eq!(code, 200);
        assert!(body.contains("gopher-fls.image-line.com"));
    }

    #[test]
    fn ports_are_valid_and_free() {
        let p = free_port().unwrap();
        assert_ne!(p, 0);
        let listener = TcpListener::bind(("127.0.0.1", p)).unwrap();
        drop(listener);
        assert_eq!(pick_port(Some(p)).unwrap(), p);
    }
}
