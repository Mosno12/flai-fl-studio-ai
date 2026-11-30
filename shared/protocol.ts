// Shared contracts. Frozen at v1: do not rename fields.
export const BRIDGE_VERSION = 1;
export const FL_URL_MARKER = 'gopher-fls.image-line.com';
export const MAX_RESULT_CHARS = 45_000;

export interface Target { id: string; url: string; title: string; webSocketDebuggerUrl: string }
export type BridgeState = 'down' | 'connecting' | 'ready' | 'busy';
export interface BridgeStatus {
  state: BridgeState;
  flVersion?: string;
  tempo?: number;
  project?: string;
  lastError?: string;
  catalogCount?: number;
  channels?: number;
  plugins?: number;
  customPlugins?: number;
  style?: string | null;
  key?: string | null;
}
export interface ToolDescriptor { name: string; description: string; inputSchema: Record<string, unknown> }
export interface ToolResult { ok: boolean; text: string; isError: boolean }

export interface JournalEntry {
  ts: string; planId?: string; tool: string; args: Record<string, unknown>;
  before?: unknown; after?: unknown; seed?: number; ok: boolean; error?: string;
}
export interface PlanItem {
  id: string; title: string; tool: string; args: Record<string, unknown>;
  destructive: boolean; status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; error?: string;
}
export interface Plan {
  id: string;
  prompt: string;
  styleId: string | null;
  seed: number;
  items: PlanItem[];
  createdAt: string;
  goal?: string;
  reply?: string;
  autoRun?: boolean;
  continue?: boolean;
}

export type ChatEvent =
  | { type: 'token'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'message'; text: string }
  | { type: 'plan'; plan: Plan }
  | { type: 'tool'; itemId: string; status: 'running' | 'done' | 'failed'; text?: string }
  | { type: 'progress'; label: string; step: number; total: number; phase?: string }
  | { type: 'notice'; text: string }
  | { type: 'error'; code: string; text: string }
  | { type: 'done' };

export interface StyleProfile {
  id: string; name: string; bpm: [number, number]; swing: [number, number]; keys: string[];
  sections: Array<[string, number]>;
  drums: { kick: string; snare: string; hats: string; perc: string };
  bass: string; harmony: string;
  mix: Record<string, number>;
  chains: Record<string, string[]>;
  rules: string[];
}

export interface StyleNote { channel: string; pattern: string; notes: Array<{ pitch: number; start: number; length: number; velocity: number }> }
export interface Scaffold { name: string; sections: Array<[string, number]>; channels: Array<{ role: string; plugin: string; colour: string }>; notes: StyleNote[] }
