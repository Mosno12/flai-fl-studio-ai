# Frozen v1 contracts (owners must not change without integration owner)

Repo: Node 26, TS strict, esbuild. Rust crates own their dirs. No new deps without need.

## CDP package — apps/cdp/src/index.ts
```ts
export const FL_URL_MARKER = 'gopher-fls.image-line.com';
export interface Target { id: string; url: string; title: string; webSocketDebuggerUrl: string }
export async function fetchTargets(port: number): Promise<Target[]>;
export async function waitTarget(port: number, pred: (u: string) => boolean, timeoutMs: number, onWait?: (ms: number) => void): Promise<Target>;
export class Cdp {
  static connect(url: string): Promise<Cdp>;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(method: string, cb: (params: any) => void): void;
  close(): void;
}
export class Supervisor {
  constructor(opts: { port: number; bridgeSource: string; uiSource?: string; config: Record<string, unknown>;
    onStatus?: (s: BridgeStatus) => void; log?: (line: string) => void });
  start(): Promise<void>;                 // resolves when bridge is injected on the gopher target
  call(name: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<ToolResult>;
  getCatalog(timeoutMs?: number): Promise<ToolDescriptor[]>;
  status(): BridgeStatus;
  close(): Promise<void>;
}
```
Supervisor owns: target wait/loop, Page.addScriptToEvaluateOnNewDocument, re-eval on frameNavigated, reconnect on detach, and a serialized queue in front of the bridge. Injected config = `window.__FLAI_CFG = <config>`.

## Injected bridge — inject/fl-bridge.js (classic script, idempotent)
Defines `window.__flai = { version, call(name,args,timeoutMs): Promise<ToolResult>, catalog(timeoutMs): Promise<ToolDescriptor[]>, status(): BridgeStatus, subscribe(cb) }`.
- Single-flight + queue; 35s timeout then reset; parses `{result:{content:[{type:'text',text}]}}` and bare strings.
- `isError:true` => `{ok:false,text,isError:true}` (tool error, bridge alive). Thrown/timeout => rejected promise.
- Catalog via `sh.MCPTools='1'` → `flHelper.onMCPTools`; cached; max age 60s.
- No network calls. Uses `chrome.webview.hostObjects.script_handler` (fallback global `script_handler`).

## UI — inject/ui/ui.ts -> dist/ui.js (IIFE, no imports left)
Shadow DOM `attachShadow({mode:'closed'})`, root element `#flai-root`. Reads `window.__FLAI_CFG = { port, token, version }`. Talks only to `http://127.0.0.1:<port>` with `X-FLAI-Token`. Bridge status via `window.__flai?.status()`.

## Agent HTTP — apps/agent/src/server.ts
All JSON; CORS `*`; auth header `X-FLAI-Token` (SSE also `?token=`).
`GET /health` → `{ok, version, bridge}`; `GET /events` SSE ChatEvent; `POST /chat {text}` → `{planId}` (events streamed); `POST /plans/:id/approve`; `POST /plans/:id/reject`; `PATCH /plans/:id/items/:itemId {args}`; `POST /command {name,args}`; `POST /undo {to?: string}`; `GET /catalog`; `GET /styles`.
Runtime files: `%LOCALAPPDATA%\flai\bridge.json` `{port,token,pid,flVersion}`, journal `journal.jsonl`.

## Agent internals
`tools.ts` exports `createToolRegistry(bridge: BridgeLike, journal: Journal, styles: StyleStore)` with `execute(name, args): Promise<ToolResult>`; domain tools listed in PROMPT §4. `llm.ts` exports `planTurn(input): AsyncGenerator<ChatEvent>` and `applyPlan(plan, deps)`.
`styles.ts` exports `loadStyles(dir): StyleStore`, `planScaffold(profile, seed): Scaffold`.
`BridgeLike = { call(name,args?): Promise<ToolResult>; status(): BridgeStatus }`.

## Launcher — apps/launcher (Rust, bin flai-launcher.exe)
`flai-launcher [--fl-path P] [--no-agent]`; free port; env `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`; spawn agent (`node apps/agent/dist/server.js` with `FLAI_CDP_PORT`, `FLAI_HOME`, bridge/ui paths); PostMessage F1 every 30s until gopher target; single-instance mutex; on exit kill agent. CLI `status`.

## Patcher — apps/patcher (Rust, bin flai-patcher.exe)
`apply|verify|restore|runtime --manifest patches/x.json [--dry-run] [--fl-dir D] [--pid N] [--all]`.
Manifest: `{flVersion,file,sha256,patches:[{id,kind:'bytes',pattern,offsetFromMatch,orig,new,note}]}`. Pattern nibble mask `??`. Gate on SHA-256 + FileVersion; refusal exit 3. Runtime: scan module memory, VirtualProtectEx+WriteProcessMemory, no disk write.

## Ownership
1 cdp; 2 probe; 3 launcher; 4 bridge; 5 server/journal; 6 llm/tools; 7 ui; 8 styles; 9 IDA+patches; 10 patcher/installer/tests(contract).
