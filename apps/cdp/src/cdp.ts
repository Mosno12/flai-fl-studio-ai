// Minimal DevTools-protocol client over the global WebSocket (Node 26).
// No dependencies: one socket, request ids, per-request deadlines, events.
import type { Target } from '../../../shared/protocol';
import { deferred } from './queue.js';

export const FL_URL_MARKER = 'gopher-fls.image-line.com';

const TARGET_POLL_MS = 500;
const CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 2_000;

function delay(ms: number): Promise<void> {
  const { promise, resolve } = deferred<void>();
  setTimeout(resolve, ms);
  return promise;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export async function fetchTargets(port: number): Promise<Target[]> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`CDP /json/list HTTP ${res.status}`);
  const raw: unknown = await res.json();
  if (!Array.isArray(raw)) throw new Error('CDP /json/list returned non-array');

  const targets: Target[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (o.type !== 'page') continue;
    if (typeof o.id !== 'string' || typeof o.url !== 'string') continue;
    if (typeof o.webSocketDebuggerUrl !== 'string' || !o.webSocketDebuggerUrl) continue;
    targets.push({
      id: o.id,
      url: o.url,
      title: typeof o.title === 'string' ? o.title : '',
      webSocketDebuggerUrl: o.webSocketDebuggerUrl,
    });
  }
  return targets;
}

export async function waitTarget(
  port: number,
  pred: (url: string) => boolean,
  timeoutMs: number,
  onWait?: (elapsedMs: number) => void,
): Promise<Target> {
  const started = Date.now();
  for (;;) {
    let targets: Target[] = [];
    try {
      targets = await fetchTargets(port);
    } catch {
      // Port not listening yet / transient HTTP error: keep polling.
    }
    const hit = targets.find((t) => t.url.includes(FL_URL_MARKER) && pred(t.url));
    if (hit) return hit;

    const elapsed = Date.now() - started;
    if (elapsed >= timeoutMs) {
      throw new Error(`CDP target not found on port ${port} within ${timeoutMs}ms`);
    }
    onWait?.(elapsed);
    await delay(Math.min(TARGET_POLL_MS, timeoutMs - elapsed));
  }
}

export class Cdp {
  readonly #ws: WebSocket;
  #nextId = 0;
  #pending = new Map<number, Pending>();
  #handlers = new Map<string, Set<(params: unknown) => void>>();
  #closeHandlers = new Set<() => void>();
  #closed = false;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener('message', (ev: MessageEvent) => this.#onMessage(ev));
    ws.addEventListener('close', () => this.#onClose());
  }

  static connect(url: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<Cdp> {
    const { promise, resolve, reject } = deferred<Cdp>();
    {
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch (err) {
        reject(new Error(`CDP connect failed: ${err instanceof Error ? err.message : String(err)}`));
        return promise;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // already gone
        }
        reject(new Error(`CDP connect timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      ws.addEventListener(
        'open',
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(new Cdp(ws));
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error('CDP websocket error'));
        },
        { once: true },
      );
    }
    return promise;
  }

  send(method: string, params?: Record<string, unknown>, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error(`CDP closed (${method})`));
    const id = ++this.#nextId;
    const { promise, resolve, reject } = deferred<unknown>();
    const timer = setTimeout(() => {
      this.#pending.delete(id);
      reject(new Error(`CDP timeout ${timeoutMs}ms (${method})`));
    }, timeoutMs);
    this.#pending.set(id, { resolve, reject, timer });
    try {
      this.#ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    } catch (err) {
      clearTimeout(timer);
      this.#pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
    return promise;
  }

  on(method: string, cb: (params: unknown) => void): void {
    let set = this.#handlers.get(method);
    if (!set) {
      set = new Set();
      this.#handlers.set(method, set);
    }
    set.add(cb);
  }

  onClose(cb: () => void): void {
    this.#closeHandlers.add(cb);
  }

  get closed(): boolean {
    return this.#closed;
  }

  close(): void {
    if (this.#closed) return;
    this.#onClose();
    try {
      this.#ws.close();
    } catch {
      // already gone
    }
  }

  #onMessage(ev: MessageEvent): void {
    if (typeof ev.data !== 'string') return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (typeof msg.id === 'number') {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      clearTimeout(pending.timer);
      const error = msg.error as { message?: unknown } | undefined;
      if (error) {
        pending.reject(new Error(typeof error.message === 'string' ? error.message : 'CDP error'));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method === 'string') {
      const set = this.#handlers.get(msg.method);
      if (!set) return;
      for (const cb of set) {
        try {
          cb(msg.params);
        } catch {
          // listener failures must not break the socket loop
        }
      }
    }
  }

  #onClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('CDP connection closed'));
    }
    this.#pending.clear();
    for (const cb of this.#closeHandlers) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
    this.#closeHandlers.clear();
  }
}
