// Supervisor: finds the gopher page, injects bridge+UI, keeps them alive across
// navigations/detach, and serializes every bridge call. No dependencies.
import { Cdp, FL_URL_MARKER, waitTarget } from './cdp.js';
import { deferred, SerialQueue } from './queue.js';
import type { BridgeStatus, Target, ToolDescriptor, ToolResult } from '../../../shared/protocol';

const WAIT_TARGET_MS = 120_000;
const RECONNECT_BACKOFF_MS = 2_000;
const BRIDGE_WAIT_MS = 10_000;
const BRIDGE_DEADLINE_MS = 35_000;
const CDP_SLACK_MS = 3_000;
const MAX_RESULT_CHARS = 45_000;
const EXPECTED_TOOL_COUNT = 48;
const BRIDGE_POLL_MS = 100;

export interface SupervisorOptions {
  port: number;
  bridgeSource: string;
  uiSource?: string;
  config: Record<string, unknown>;
  onStatus?: (s: BridgeStatus) => void;
  log?: (line: string) => void;
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = deferred<void>();
  setTimeout(resolve, ms);
  return promise;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function truncate(text: string): string {
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS - 20)}\n[…truncated]` : text;
}

function shapeResult(value: unknown): ToolResult {
  if (typeof value === 'string') return { ok: true, text: truncate(value), isError: false };
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    const text = typeof o.text === 'string' ? o.text : JSON.stringify(value);
    const ok = o.ok !== false;
    return { ok, text: truncate(text), isError: o.isError === true || !ok };
  }
  return { ok: true, text: truncate(String(value)), isError: false };
}

export class Supervisor {
  readonly #port: number;
  readonly #source: string;
  readonly #onStatus: (s: BridgeStatus) => void;
  readonly #log: (line: string) => void;
  readonly #queue = new SerialQueue();

  #state: BridgeStatus['state'] = 'down';
  #flVersion: string | undefined;
  #tempo: number | undefined;
  #project: string | undefined;
  #lastError: string | undefined;
  #catalogCount: number | undefined;

  #cdp: Cdp | undefined;
  #loopPromise: Promise<void> | undefined;
  #started = false;
  #closing = false;

  constructor(opts: SupervisorOptions) {
    if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65_535) {
      throw new Error(`invalid CDP port: ${String(opts.port)}`);
    }
    this.#port = opts.port;
    this.#onStatus = opts.onStatus ?? (() => {});
    this.#log = opts.log ?? (() => {});
    const parts = [opts.bridgeSource, `window.__FLAI_CFG = ${JSON.stringify(opts.config ?? {})};`];
    if (opts.uiSource) parts.push(opts.uiSource);
    this.#source = parts.join('\n;\n');
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.#closing = false;
    this.#setState('connecting');
    await this.#loop();
  }

  async call(name: string, args: Record<string, unknown> = {}, timeoutMs = BRIDGE_DEADLINE_MS): Promise<ToolResult> {
    const deadline = timeoutMs + CDP_SLACK_MS;
    const result = await this.#queue.run(async () => {
      this.#assertOpen();
      this.#setState('busy');
      try {
        await this.#ensureBridge(BRIDGE_WAIT_MS);
        const expression = `window.__flai.call(${JSON.stringify(name)}, ${JSON.stringify(args)}, ${String(timeoutMs)})`;
        const value = await this.#evaluate(expression, deadline, true);
        return shapeResult(value);
      } catch (err) {
        this.#lastError = errorText(err);
        throw err;
      } finally {
        if (!this.#closing) this.#setState(this.#cdp ? 'ready' : 'down');
      }
    }, deadline);
    void this.#refreshStatus();
    return result;
  }

  async getCatalog(timeoutMs = BRIDGE_DEADLINE_MS): Promise<ToolDescriptor[]> {
    const deadline = timeoutMs + CDP_SLACK_MS;
    const value = await this.#queue.run(async () => {
      this.#assertOpen();
      this.#setState('busy');
      try {
        await this.#ensureBridge(BRIDGE_WAIT_MS);
        return await this.#evaluate(`window.__flai.catalog(${String(timeoutMs)})`, deadline, true);
      } finally {
        if (!this.#closing) this.#setState(this.#cdp ? 'ready' : 'down');
      }
    }, deadline);

    if (!Array.isArray(value)) throw new Error('catalog: bridge returned non-array');
    const tools: ToolDescriptor[] = [];
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      if (typeof o.name !== 'string' || !o.name) continue;
      tools.push({
        name: o.name,
        description: typeof o.description === 'string' ? o.description : '',
        inputSchema:
          o.inputSchema && typeof o.inputSchema === 'object'
            ? (o.inputSchema as Record<string, unknown>)
            : {},
      });
    }
    if (tools.length !== EXPECTED_TOOL_COUNT) {
      this.#log(`catalog: expected ${EXPECTED_TOOL_COUNT} tools, got ${tools.length}`);
    }
    this.#catalogCount = tools.length;
    return tools;
  }

  status(): BridgeStatus {
    const s: BridgeStatus = { state: this.#state };
    if (this.#flVersion !== undefined) s.flVersion = this.#flVersion;
    if (this.#tempo !== undefined) s.tempo = this.#tempo;
    if (this.#project !== undefined) s.project = this.#project;
    if (this.#lastError !== undefined) s.lastError = this.#lastError;
    if (this.#catalogCount !== undefined) s.catalogCount = this.#catalogCount;
    return s;
  }

  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    const cdp = this.#cdp;
    this.#cdp = undefined;
    cdp?.close();
    this.#setState('down');
  }

  async #loop(): Promise<void> {
    if (this.#loopPromise) return this.#loopPromise;
    this.#loopPromise = this.#loopBody().finally(() => {
      this.#loopPromise = undefined;
    });
    return this.#loopPromise;
  }

  async #loopBody(): Promise<void> {
    while (!this.#closing) {
      let cdp: Cdp | undefined;
      try {
        const target: Target = await waitTarget(
          this.#port,
          (url) => url.includes(FL_URL_MARKER),
          WAIT_TARGET_MS,
          (elapsed) => this.#setState('connecting', `waiting for gopher target (${Math.round(elapsed / 1000)}s)`),
        );
        cdp = await Cdp.connect(target.webSocketDebuggerUrl);
        this.#cdp = cdp;
        cdp.onClose(() => this.#onDetached(cdp!, 'CDP socket closed'));
        cdp.on('Inspector.detached', () => this.#onDetached(cdp!, 'Inspector.detached'));
        cdp.on('Page.frameNavigated', () => void this.#reinject());

        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Inspector.enable').catch(() => {});
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: this.#source });
        await this.#evaluateSource(cdp);
        await this.#ensureBridge(BRIDGE_WAIT_MS);
        this.#lastError = undefined;
        this.#setState('ready');
        this.#log(`bridge injected on ${target.url}`);
        void this.#refreshStatus();
        return;
      } catch (err) {
        if (this.#closing) return;
        this.#lastError = errorText(err);
        this.#setState('down', this.#lastError);
        this.#log(`supervisor: ${this.#lastError}; retrying in ${RECONNECT_BACKOFF_MS}ms`);
        if (cdp) {
          if (this.#cdp === cdp) this.#cdp = undefined;
          cdp.close();
        }
        await delay(RECONNECT_BACKOFF_MS);
      }
    }
  }

  #onDetached(cdp: Cdp, reason: string): void {
    if (this.#closing || this.#cdp !== cdp) return;
    this.#cdp = undefined;
    this.#lastError = reason;
    this.#setState('down', reason);
    this.#log(`supervisor: ${reason}; reconnecting`);
    cdp.close();
    void this.#loop().catch(() => {});
  }

  async #reinject(): Promise<void> {
    const cdp = this.#cdp;
    if (!cdp || this.#closing) return;
    try {
      await this.#evaluateSource(cdp);
      this.#log('bridge re-evaluated after navigation');
    } catch (err) {
      this.#log(`reinject failed: ${errorText(err)}`);
    }
  }

  async #evaluateSource(cdp: Cdp): Promise<void> {
    const raw = (await cdp.send('Runtime.evaluate', {
      expression: this.#source,
      awaitPromise: false,
      returnByValue: true,
    })) as { exceptionDetails?: { text?: string; exception?: { description?: string } } } | undefined;
    const details = raw?.exceptionDetails;
    if (details) {
      throw new Error(details.exception?.description ?? details.text ?? 'injection threw');
    }
  }

  async #evaluate(expression: string, timeoutMs: number, awaitPromise: boolean): Promise<unknown> {
    const cdp = this.#cdp;
    if (!cdp) throw new Error('CDP not connected');
    const raw = (await cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise, returnByValue: true },
      timeoutMs,
    )) as
      | { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }
      | undefined;
    const details = raw?.exceptionDetails;
    if (details) {
      throw new Error(details.exception?.description ?? details.text ?? 'Runtime.evaluate exception');
    }
    return raw?.result?.value;
  }

  async #ensureBridge(timeoutMs: number): Promise<void> {
    const started = Date.now();
    for (;;) {
      if (this.#closing) throw new Error('supervisor closed');
      const present = await this.#evaluate(
        '!!(window.__flai && typeof window.__flai.call === "function")',
        timeoutMs,
        false,
      );
      if (present === true) return;
      if (Date.now() - started >= timeoutMs) throw new Error('bridge not present after injection');
      await delay(BRIDGE_POLL_MS);
    }
  }

  async #refreshStatus(): Promise<void> {
    const cdp = this.#cdp;
    if (!cdp || this.#closing) return;
    try {
      const value = await this.#evaluate(
        'window.__flai && typeof window.__flai.status === "function" ? window.__flai.status() : null',
        CDP_SLACK_MS * 2,
        true,
      );
      if (!value || typeof value !== 'object') return;
      const o = value as Record<string, unknown>;
      if (typeof o.flVersion === 'string') this.#flVersion = o.flVersion;
      if (typeof o.tempo === 'number') this.#tempo = o.tempo;
      if (typeof o.project === 'string') this.#project = o.project;
      if (typeof o.catalogCount === 'number') this.#catalogCount = o.catalogCount;
      if (typeof o.lastError === 'string') this.#lastError = o.lastError;
    } catch {
      // best-effort only
    }
  }

  #assertOpen(): void {
    if (this.#closing) throw new Error('supervisor closed');
    if (!this.#cdp) throw new Error('CDP not connected');
  }

  #setState(state: BridgeStatus['state'], lastError?: string): void {
    this.#state = state;
    if (lastError !== undefined) this.#lastError = lastError;
    this.#onStatus(this.status());
  }
}
