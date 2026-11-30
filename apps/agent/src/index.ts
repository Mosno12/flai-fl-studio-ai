// Agent process entry: config, journal, HTTP API and the CDP supervisor.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BridgeStatus, ToolDescriptor, ToolResult } from '../../../shared/protocol.js';
import { loadConfig, ensureHome, removeBridgeFile, writeBridgeFile } from './config.ts';
import { FileJournal } from './journal.ts';
import { startServer, type AgentServer, type ServerBridge } from './server.ts';

interface SupervisorLike {
  start(): Promise<void>;
  call(name: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<ToolResult>;
  getCatalog(timeoutMs?: number): Promise<ToolDescriptor[]>;
  status(): BridgeStatus;
  close(): Promise<void>;
}

interface CdpModule {
  Supervisor: new (opts: {
    port: number;
    bridgeSource: string;
    uiSource?: string;
    config: Record<string, unknown>;
    onStatus?: (status: BridgeStatus) => void;
    log?: (line: string) => void;
  }) => SupervisorLike;
}

function log(line: string): void {
  process.stderr.write(`[flai-agent] ${line}\n`);
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function envPath(...names: string[]): string | null {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return null;
}

async function main(): Promise<void> {
  const cdpPortRaw = process.env.FLAI_CDP_PORT?.trim();
  const cdpPort = Number(cdpPortRaw);
  if (!Number.isInteger(cdpPort) || cdpPort <= 0 || cdpPort > 65_535) {
    throw new Error('FLAI_CDP_PORT не задан или некорректен');
  }

  const bridgeSourcePath =
    envPath('FLAI_BRIDGE_SOURCE', 'FLAI_BRIDGE_PATH', 'FLAI_BRIDGE') ??
    join(process.cwd(), 'inject', 'fl-bridge.js');
  const uiSourcePath =
    envPath('FLAI_UI_SOURCE', 'FLAI_UI_PATH', 'FLAI_UI') ??
    join(process.cwd(), 'inject', 'ui', 'dist', 'ui.js');
  const bridgeSource = await readFile(bridgeSourcePath, 'utf8');
  let uiSource: string | null = null;
  try {
    uiSource = await readFile(uiSourcePath, 'utf8');
  } catch {
    log(`ui.js не найден: ${uiSourcePath} (мост будет работать без панели)`);
  }

  const config = loadConfig();
  await ensureHome(config.home);
  const journal = new FileJournal(config.journalPath, {
    call: (name, args) => supervisor ? supervisor.call(name, args) : missingBridge(),
  });

  let supervisor: SupervisorLike | null = null;
  const missingBridge = (): Promise<ToolResult> =>
    Promise.resolve({ ok: false, text: 'мост FL ещё не подключён', isError: true });

  const bridge: ServerBridge = {
    call: (name, args) => (supervisor ? supervisor.call(name, args) : missingBridge()),
    status: () => supervisor?.status() ?? { state: 'connecting' },
    getCatalog: (timeoutMs) =>
      supervisor ? supervisor.getCatalog(timeoutMs) : Promise.reject(new Error('мост FL ещё не подключён')),
  };

  const server: AgentServer = await startServer({
    config,
    bridge,
    journal,
    onStatus: (status) => log(`bridge: ${status.state}`),
  });

  let flVersion = config.flVersion;
  let stopping = false;
  let lastState: BridgeStatus['state'] = 'connecting';
  let lastNoticeState: BridgeStatus['state'] | null = null;

  const publishFile = async (): Promise<void> => {
    await writeBridgeFile(config.home, {
      port: server.port,
      token: config.token,
      pid: process.pid,
      flVersion,
    });
  };
  await publishFile();
  log(`агент слушает ${server.url}`);

  const cdp = (await (
    // Delivered by the apps/cdp owner; imported at runtime so a partial tree still loads.
    // @ts-ignore peer module
    import('../../cdp/src/index.ts')
  ).catch((err: unknown) => {
    throw new Error(`не удалось загрузить apps/cdp: ${err instanceof Error ? err.message : String(err)}`);
  })) as CdpModule;

  supervisor = new cdp.Supervisor({
    port: cdpPort,
    bridgeSource,
    ...(uiSource === null ? {} : { uiSource }),
    config: { port: server.port, token: config.token, version: config.version },
    onStatus: (status) => {
      if (status.flVersion && status.flVersion !== flVersion) {
        flVersion = status.flVersion;
        void publishFile().catch(() => undefined);
      }
      if (status.state !== lastState) {
        lastState = status.state;
        log(`bridge: ${status.state}${status.lastError ? ` (${status.lastError})` : ''}`);
        if (status.state !== 'busy' && status.state !== lastNoticeState) {
          lastNoticeState = status.state;
          server.broadcast({
            type: 'notice',
            text:
              status.state === 'ready'
                ? 'мост FL готов'
                : status.state === 'down'
                  ? `мост FL потерян${status.lastError ? `: ${status.lastError}` : ''}`
                  : `мост FL: ${status.state}`,
          });
        }
      }
    },
    log,
  });

  const current = supervisor;
  void (async () => {
    let started = false;
    while (!stopping) {
      if (!started) {
        try {
          await current.start();
          started = true;
          log('мост внедрён');
        } catch (err) {
          if (!stopping) log(`подключение: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await delay(2_000);
      if (current.status().state === 'down') started = false;
    }
  })();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      process.exit(1);
      return;
    }
    shuttingDown = true;
    stopping = true;
    log(`${signal}: остановка`);
    try {
      await server.close();
    } catch (err) {
      log(`server.close: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await current.close();
    } catch {
      // bridge already gone
    }
    try {
      await journal.close();
    } catch {
      // journal already gone
    }
    await removeBridgeFile(config.home);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => log(`unhandledRejection: ${String(reason)}`));
  process.on('uncaughtException', (err) => log(`uncaughtException: ${err.message}`));
}

main().catch((err: unknown) => {
  log(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
