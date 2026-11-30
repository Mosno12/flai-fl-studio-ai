#!/usr/bin/env node
// flprobe: thin CLI over the CDP supervisor. M0 contract (PROMPT §9):
// targets / open / catalog / call / status. No CDP logic lives here.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FL_URL_MARKER, Supervisor, fetchTargets, waitTarget } from '@flai/cdp';
import { BRIDGE_VERSION, type Target, type ToolResult } from '../../../shared/protocol';

const DEFAULT_PORT = 9222;
const OPEN_TARGET_WAIT_MS = 40_000;
const CONNECT_WAIT_MS = 40_000;
const OPEN_ATTEMPTS = 3;
const OPEN_RETRY_MS = 1_000;

const HERE = dirname(fileURLToPath(import.meta.url));

interface ParsedArgs {
  cmd: string | undefined;
  rest: string[];
  port: number;
  json: boolean;
}

function fail(message: string, code = 2): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function usage(): never {
  process.stderr.write(
    [
      'usage: flprobe <targets|open|catalog|call|status> [args] [--port N] [--json]',
      '  targets                 list CDP page targets',
      '  open                    press F1 in FL Studio and wait for the gopher target',
      '  catalog                 list available FL tools',
      '  call <tool> [json]      invoke a tool with JSON arguments (default {})',
      '  status                  print bridge status',
      'port: --port, $FLAI_CDP_PORT, else 9222',
    ].join('\n'),
  );
  process.exit(2);
}

function envPort(): number {
  const raw = process.env.FLAI_CDP_PORT;
  if (!raw) return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) fail(`invalid FLAI_CDP_PORT: ${raw}`);
  return n;
}

function parseArgs(argv: string[]): ParsedArgs {
  let port = envPort();
  let json = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === '--port') {
      const value = argv[i + 1];
      if (value === undefined) fail('--port needs a value');
      i += 1;
      port = parsePort(value);
    } else if (arg.startsWith('--port=')) {
      port = parsePort(arg.slice('--port='.length));
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      usage();
    } else {
      rest.push(arg);
    }
  }
  return { cmd: rest.shift(), rest, port, json };
}

function parsePort(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) fail(`invalid port: ${raw}`);
  return n;
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  // new Promise (not Promise.withResolvers): tsconfig targets ES2023 lib.
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} (${Math.round(ms / 1000)}s)`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Repo root is the nearest ancestor with inject/fl-bridge.js (dist lives in the repo).
function repoRoot(): string {
  for (const start of [HERE, process.cwd()]) {
    let dir = resolve(start);
    for (let depth = 0; depth < 10; depth += 1) {
      if (existsSync(join(dir, 'inject', 'fl-bridge.js'))) return dir;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  fail('cannot locate inject/fl-bridge.js (run from the repo or set FLAI_BRIDGE_FILE)');
}

function bridgeSource(): string {
  const file = process.env.FLAI_BRIDGE_FILE ?? join(repoRoot(), 'inject', 'fl-bridge.js');
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    fail(`cannot read bridge source ${file}: ${errorText(err)}`);
  }
}

// Optional runtime token/version written by the launcher; the probe only injects the bridge.
function bridgeConfig(port: number): Record<string, unknown> {
  const config: Record<string, unknown> = { port, version: BRIDGE_VERSION };
  const home = process.env.LOCALAPPDATA;
  if (!home) return config;
  try {
    const raw = JSON.parse(readFileSync(join(home, 'flai', 'bridge.json'), 'utf8')) as Record<string, unknown>;
    if (typeof raw.token === 'string' && raw.token) config.token = raw.token;
    if (typeof raw.flVersion === 'string' && raw.flVersion) config.flVersion = raw.flVersion;
  } catch {
    // no runtime file: fine, the bridge does not need one
  }
  return config;
}

function createSupervisor(port: number): Supervisor {
  return new Supervisor({
    port,
    bridgeSource: bridgeSource(),
    config: bridgeConfig(port),
    log: process.env.FLAI_DEBUG ? (line) => process.stderr.write(`[cdp] ${line}\n`) : () => {},
  });
}

async function connect(port: number): Promise<Supervisor> {
  const supervisor = createSupervisor(port);
  try {
    await withTimeout(supervisor.start(), CONNECT_WAIT_MS, `no FL bridge on port ${port}`);
    return supervisor;
  } catch (err) {
    void supervisor.close().catch(() => {});
    throw err;
  }
}

function printTarget(target: Target): void {
  process.stdout.write(`${target.id}\t${target.title}\t${target.url}\n`);
}

async function cmdTargets(port: number, json: boolean): Promise<number> {
  const targets = await fetchTargets(port);
  if (json) process.stdout.write(`${JSON.stringify(targets)}\n`);
  else for (const target of targets) printTarget(target);
  return 0;
}

// C# P/Invoke helper. F1 is a system key: WM_SYSKEYDOWN/WM_SYSKEYUP (0x0104/0x0105),
// wParam VK_F1 (0x70). lParam = repeat(1) | scan(0x3B)<<16 | context(1)<<29,
// key-up also sets previous-state(1)<<30 and transition(1)<<31:
// down 0x203B0001, up 0xC03B0001. Matches the launcher's PostMessage approach.
const PRESS_F1_PS = String.raw`
$ErrorActionPreference = 'Stop'
$sig = @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class FlaiWin {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lparam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lparam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder buf, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder buf, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wparam, IntPtr lparam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
}
"@
Add-Type -TypeDefinition $sig
$pids = @(Get-Process -Name FL64 -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
$found = New-Object System.Collections.ArrayList
$cb = [FlaiWin+EnumProc] {
  param($hwnd, $lparam)
  $pid2 = [uint32]0
  [void][FlaiWin]::GetWindowThreadProcessId($hwnd, [ref]$pid2)
  if ($pids.Count -gt 0 -and -not ($pids -contains [int]$pid2)) { return $true }
  $cls = New-Object System.Text.StringBuilder 256
  [void][FlaiWin]::GetClassName($hwnd, $cls, 256)
  $txt = New-Object System.Text.StringBuilder 512
  [void][FlaiWin]::GetWindowText($hwnd, $txt, 512)
  $c = $cls.ToString()
  $t = $txt.ToString()
  if ($c -eq 'FL Studio 64' -or $t -match 'FL Studio') {
    [void]$found.Add([pscustomobject]@{ hwnd = [int64]$hwnd; pid = [int]$pid2; cls = $c; title = $t; visible = [bool][FlaiWin]::IsWindowVisible($hwnd) })
  }
  return $true
}
[void][FlaiWin]::EnumWindows($cb, [IntPtr]::Zero)
if ($found.Count -eq 0) { Write-Output '{"ok":false}'; exit 3 }
$pick = $found | Where-Object { $_.cls -eq 'TFruityLoopsMainForm' } | Select-Object -First 1
if (-not $pick) { $pick = $found | Where-Object { $_.cls -eq 'FL Studio 64' } | Select-Object -First 1 }
if (-not $pick) { $pick = $found | Where-Object { $_.visible } | Select-Object -First 1 }
if (-not $pick) { $pick = $found[0] }
$h = [IntPtr]$pick.hwnd
[void][FlaiWin]::PostMessage($h, 0x0104, [IntPtr]0x70, [IntPtr]0x203B0001)
Start-Sleep -Milliseconds 70
[void][FlaiWin]::PostMessage($h, 0x0105, [IntPtr]0x70, [IntPtr]0xC03B0001)
Write-Output (ConvertTo-Json -Compress ([pscustomobject]@{ ok = $true; hwnd = $pick.hwnd; pid = $pick.pid; cls = $pick.cls; title = $pick.title }))
`;

interface FlWindow {
  ok: boolean;
  hwnd?: number;
  pid?: number;
  cls?: string;
  title?: string;
}

function pressF1(): FlWindow | undefined {
  const encoded = Buffer.from(PRESS_F1_PS, 'utf16le').toString('base64');
  for (const shell of [process.env.FLAI_POWERSHELL ?? 'powershell.exe', 'pwsh.exe']) {
    const res = spawnSync(
      shell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true },
    );
    if (res.error && res.error.message.includes('ENOENT')) continue;
    if (res.error) {
      process.stderr.write(`powershell: ${res.error.message}\n`);
      return undefined;
    }
    const line = (res.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) {
      process.stderr.write(`powershell failed: ${(res.stderr ?? '').trim()}\n`);
      return undefined;
    }
    try {
      return JSON.parse(line) as FlWindow;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function cmdOpen(port: number, json: boolean): Promise<number> {
  const existing = (await fetchTargets(port)).find((t) => t.url.includes(FL_URL_MARKER));
  if (existing) {
    if (json) process.stdout.write(`${JSON.stringify(existing)}\n`);
    else printTarget(existing);
    return 0;
  }

  let window: FlWindow | undefined;
  for (let attempt = 1; attempt <= OPEN_ATTEMPTS; attempt += 1) {
    window = pressF1();
    if (window?.ok) break;
    if (attempt < OPEN_ATTEMPTS) await delay(OPEN_RETRY_MS);
  }
  if (!window?.ok) {
    fail('FL Studio window (FL64.exe / "FL Studio 64") not found after 3 attempts', 1);
  }
  if (!json) {
    process.stderr.write(
      `F1 sent to pid ${window.pid ?? '?'} "${window.cls ?? ''}" ${window.title ?? ''}; waiting for target\n`,
    );
  }
  const target = await waitTarget(
    port,
    (url) => url.includes(FL_URL_MARKER),
    OPEN_TARGET_WAIT_MS,
    (elapsed) => {
      if (process.env.FLAI_DEBUG) process.stderr.write(`waiting for gopher target ${Math.round(elapsed / 1000)}s\n`);
    },
  );
  if (json) process.stdout.write(`${JSON.stringify(target)}\n`);
  else printTarget(target);
  return 0;
}

function printResult(result: ToolResult, json: boolean): void {
  if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else process.stdout.write(`${result.text.length > 0 ? result.text : '(empty result)'}\n`);
}

async function cmdCall(port: number, rest: string[], json: boolean): Promise<number> {
  const tool = rest[0];
  if (!tool) usage();
  const raw = rest[1] ?? '{}';
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected an object');
    args = parsed as Record<string, unknown>;
  } catch (err) {
    fail(`invalid JSON arguments: ${errorText(err)}`);
  }

  const supervisor = await connect(port);
  try {
    const result = await supervisor.call(tool, args);
    printResult(result, json);
    return result.ok ? 0 : 1;
  } finally {
    await supervisor.close();
  }
}

async function cmdCatalog(port: number, json: boolean): Promise<number> {
  const supervisor = await connect(port);
  try {
    const tools = await supervisor.getCatalog();
    if (json) process.stdout.write(`${JSON.stringify(tools)}\n`);
    else for (const tool of tools) process.stdout.write(`${tool.name}\t${tool.description}\n`);
    return 0;
  } finally {
    await supervisor.close();
  }
}

async function cmdStatus(port: number): Promise<number> {
  let supervisor: Supervisor | undefined;
  let ready = false;
  try {
    supervisor = createSupervisor(port);
    await withTimeout(supervisor.start(), CONNECT_WAIT_MS, `no FL bridge on port ${port}`);
    ready = true;
  } catch {
    // still print the status we have
  }
  const status = supervisor?.status() ?? { state: 'down' as const };
  process.stdout.write(`${JSON.stringify(status)}\n`);
  if (supervisor) void supervisor.close().catch(() => {});
  return ready ? 0 : 1;
}

async function main(argv: string[]): Promise<void> {
  const { cmd, rest, port, json } = parseArgs(argv);
  if (!cmd) usage();
  if (cmd !== 'call' && rest.length > 0) fail(`unexpected arguments: ${rest.join(' ')}`);

  let code: number;
  try {
    switch (cmd) {
      case 'targets':
        code = await cmdTargets(port, json);
        break;
      case 'open':
        code = await cmdOpen(port, json);
        break;
      case 'catalog':
        code = await cmdCatalog(port, json);
        break;
      case 'call':
        code = await cmdCall(port, rest, json);
        break;
      case 'status':
        code = await cmdStatus(port);
        break;
      default:
        fail(`unknown command: ${cmd}`);
    }
  } catch (err) {
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, text: errorText(err), isError: true })}\n`);
    process.stderr.write(`bridge: ${errorText(err)}\n`);
    code = 2;
  }
  process.exitCode = code;
}

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
});

await main(process.argv.slice(2));
