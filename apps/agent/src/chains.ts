// Persistent user FX & channel chain presets ("Запомни мой звук / вокальную цепь").
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord } from './config.ts';

export interface SavedChainEffect {
  plugin: string;
  slot: number;
  mix?: number;
  muted?: boolean;
  params?: Record<string, number>;
}

export interface SavedChain {
  id: string;
  name: string;
  kind: 'mixer' | 'vocal' | 'master' | 'channel';
  volumeDb?: number;
  pan?: number;
  stereoSeparation?: number;
  generator?: string;
  effects: SavedChainEffect[];
  createdAt: string;
  updatedAt: string;
}

const MAX_CHAINS = 64;

export class ChainStore {
  readonly #path: string;
  #chains: SavedChain[] = [];
  #loaded = false;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(homeDir: string) {
    this.#path = join(homeDir, 'chains.json');
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      const raw = JSON.parse(await readFile(this.#path, 'utf8')) as unknown;
      if (isRecord(raw) && Array.isArray(raw['chains'])) {
        this.#chains = raw['chains'].filter(
          (entry): entry is SavedChain =>
            isRecord(entry) &&
            typeof entry['id'] === 'string' &&
            typeof entry['name'] === 'string' &&
            Array.isArray(entry['effects']),
        );
      }
    } catch {
      this.#chains = [];
    }
  }

  #save(): Promise<void> {
    const payload = JSON.stringify({ version: 1, chains: this.#chains.slice(0, MAX_CHAINS) }, null, 2);
    const task = this.#writeQueue.then(async () => {
      await mkdir(join(this.#path, '..'), { recursive: true });
      await writeFile(this.#path, payload, 'utf8');
    });
    this.#writeQueue = task.catch(() => {});
    return task;
  }

  list(): SavedChain[] {
    return this.#chains.map((c) => ({ ...c, effects: c.effects.map((e) => ({ ...e })) }));
  }

  get(idOrName: string): SavedChain | null {
    const q = idOrName.trim();
    if (!q) return null;
    const byId = this.#chains.find((c) => c.id === q);
    if (byId) return { ...byId, effects: byId.effects.map((e) => ({ ...e })) };
    const lower = q.toLowerCase();
    const exact = this.#chains.find((c) => c.name.trim().toLowerCase() === lower);
    if (exact) return { ...exact, effects: exact.effects.map((e) => ({ ...e })) };
    const partial = this.#chains.find((c) => c.name.trim().toLowerCase().includes(lower));
    return partial ? { ...partial, effects: partial.effects.map((e) => ({ ...e })) } : null;
  }

  async save(input: Omit<SavedChain, 'id' | 'createdAt' | 'updatedAt'>): Promise<SavedChain> {
    await this.load();
    const name = input.name.trim();
    if (!name) throw new Error('Имя цепочки обязательно');
    const now = new Date().toISOString();
    const lower = name.toLowerCase();
    const existingIdx = this.#chains.findIndex((c) => c.name.trim().toLowerCase() === lower);
    const record: SavedChain = {
      id: existingIdx >= 0 ? this.#chains[existingIdx]!.id : randomUUID(),
      name,
      kind: input.kind,
      ...(input.volumeDb !== undefined ? { volumeDb: input.volumeDb } : {}),
      ...(input.pan !== undefined ? { pan: input.pan } : {}),
      ...(input.stereoSeparation !== undefined ? { stereoSeparation: input.stereoSeparation } : {}),
      ...(input.generator ? { generator: input.generator } : {}),
      effects: input.effects.map((e) => ({ ...e })),
      createdAt: existingIdx >= 0 ? this.#chains[existingIdx]!.createdAt : now,
      updatedAt: now,
    };
    if (existingIdx >= 0) {
      this.#chains.splice(existingIdx, 1);
    }
    this.#chains.unshift(record);
    if (this.#chains.length > MAX_CHAINS) this.#chains = this.#chains.slice(0, MAX_CHAINS);
    await this.#save();
    return { ...record, effects: record.effects.map((e) => ({ ...e })) };
  }

  async remove(idOrName: string): Promise<boolean> {
    await this.load();
    const q = idOrName.trim().toLowerCase();
    const before = this.#chains.length;
    this.#chains = this.#chains.filter(
      (c) => c.id.toLowerCase() !== q && c.name.trim().toLowerCase() !== q,
    );
    if (this.#chains.length === before) return false;
    await this.#save();
    return true;
  }
}
