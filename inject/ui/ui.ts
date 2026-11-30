import type { BridgeStatus, ChatEvent, Plan, PlanItem } from '../../shared/protocol';
import {
  MAX_INPUT_CHARS,
  applyCommand,
  clampText,
  escapeHtml,
  filterSlash,
  formatArgs,
  formatClock,
  isNearBottom,
  parseArgsJson,
  parseCfg,
  statusLabel,
  statusTone,
  type SlashCommand,
  type UiCfg,
} from './pure';

declare global {
  interface Window {
    __FLAI_CFG?: unknown;
    __flai?: {
      version?: number;
      status?: () => BridgeStatus | null | undefined;
    };
  }
}

interface InventoryEntry {
  name: string;
  path: string;
  category: string;
  format?: string;
  isCustom?: boolean;
  kind: 'generator' | 'effect';
}

interface SkillEntry {
  name: string;
  description: string;
  source: 'builtin' | 'user';
}

interface ChatSummaryEntry {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  preview: string;
}

interface UploadAttachmentUi {
  id: string;
  name: string;
  kind: 'image' | 'audio' | 'midi' | 'text';
  summary?: string;
}

interface ChatSessionEntry {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: Array<{
    id: string;
    role: 'user' | 'assistant' | 'system' | 'error';
    text: string;
    ts: string;
    attachments?: UploadAttachmentUi[];
  }>;
}

const HOTKEY = { ctrl: true, alt: true, key: 'g' } as const;

const QUICK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  { label: 'Трэп 140 BPM', prompt: 'Сделай тёмный трэп бит 140 BPM в Am' },
  { label: 'Рейдж / Yeat', prompt: 'Сделай агрессивный рейдж бит в стиле Yeat 148 BPM' },
  { label: 'Дрилл 142 BPM', prompt: 'Сделай агрессивный дрилл бит 142 BPM в Fm' },
  { label: 'Фонк 132 BPM', prompt: 'Сделай фонк бит с плотным 808 на 132 BPM' },
  { label: 'Навести порядок в микшере', prompt: 'Разведи все каналы по дорожкам микшера, сделай шины и проверь баланс' },
  { label: 'Мои VST плагины', prompt: '/plugins' },
];

const CSS = `
:host {
  all: initial;
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: clamp(370px, 30vw, 440px);
  z-index: 2147483000;
  display: flex;
  color-scheme: dark light;
  font: 13px/1.45 "Segoe UI", "Inter", system-ui, -apple-system, sans-serif;
}
:host([data-collapsed]) {
  top: 72px;
  bottom: auto;
  width: auto;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
button, textarea, input, select { font: inherit; color: inherit; }
.sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
#flai-root {
  --bg: var(--flai-bg, #121519);
  --panel: var(--flai-panel, #181b20);
  --fg: var(--flai-fg, #e6e9ef);
  --muted: var(--flai-muted, #8b95a5);
  --border: var(--flai-border, #2a303b);
  --card: var(--flai-card, #20242c);
  --card-alt: #252a34;
  --accent: var(--flai-accent, #ff8c38);
  --accent-dim: rgba(255, 140, 56, 0.14);
  --ok: #34d399;
  --warn: #fbbf24;
  --bad: #f87171;
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  height: 100%;
  background: var(--panel);
  color: var(--fg);
  border-left: 1px solid var(--border);
  box-shadow: -6px 0 24px rgba(0, 0, 0, 0.45);
}
@media (prefers-color-scheme: light) {
  #flai-root {
    --bg: var(--flai-bg, #f2f3f5);
    --panel: var(--flai-panel, #fafbfc);
    --fg: var(--flai-fg, #1b1f26);
    --muted: var(--flai-muted, #606977);
    --border: var(--flai-border, #d8dde6);
    --card: var(--flai-card, #ffffff);
    --card-alt: #f6f8fa;
    --accent: var(--flai-accent, #d96b1c);
    --accent-dim: rgba(217, 107, 28, 0.1);
    --ok: #1f8b5b;
    --warn: #b47812;
    --bad: #c53a3a;
    box-shadow: -4px 0 18px rgba(0, 0, 0, 0.1);
  }
}
@media (prefers-color-scheme: dark) {
  #flai-root {
    --bg: var(--flai-bg, #121519);
    --panel: var(--flai-panel, #181b20);
  }
}
.panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-height: 0;
  height: 100%;
  position: relative;
}
.panel.collapsed { height: auto; }
.panel.collapsed .telemetry,
.panel.collapsed .meter-bar,
.panel.collapsed .chat-bar,
.panel.collapsed .studio-bar,
.panel.collapsed .progress-wrap,
.panel.collapsed .banners,
.panel.collapsed .log,
.panel.collapsed .composer,
.panel.collapsed .slash { display: none; }

.meter-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  font-size: 11px;
  flex: 0 0 auto;
}
.meter-stats {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 112px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}
.meter-stats b { color: var(--fg); font-weight: 600; }
.meter-phase { display: inline-flex; align-items: center; gap: 4px; }
.meter-phase-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ok); }
.meter-phase-dot.warn { background: var(--warn); }
.meter-phase-dot.bad { background: var(--bad); }
.meter-bands {
  flex: 1 1 auto;
  display: flex;
  align-items: flex-end;
  gap: 5px;
  height: 30px;
}
.meter-col {
  flex: 1 1 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  height: 100%;
  justify-content: flex-end;
}
.meter-col-track {
  width: 100%;
  height: 18px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 3px;
  overflow: hidden;
  display: flex;
  align-items: flex-end;
}
.meter-col-fill {
  width: 100%;
  height: 8%;
  background: linear-gradient(180deg, #ff8c38 0%, #34d399 100%);
  transition: height 160ms ease;
}
.meter-col-lbl {
  font-size: 9px;
  color: var(--muted);
  line-height: 1;
}

.studio-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  padding: 5px 10px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.studio-btn {
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--fg);
  border-radius: 6px;
  padding: 3px 7px;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease;
}
.studio-btn:hover { border-color: var(--accent); background: var(--accent-dim); color: var(--accent); }
.icon-btn[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-dim); color: var(--accent); }

.progress-wrap {
  flex: 0 0 auto;
  padding: 6px 10px 4px;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--fg);
  gap: 8px;
}
.progress-pct { color: var(--accent); font-weight: 700; font-variant-numeric: tabular-nums; }
.progress-track {
  height: 5px;
  background: var(--card);
  border-radius: 999px;
  overflow: hidden;
  border: 1px solid var(--border);
}
.progress-fill {
  height: 100%;
  width: 0%;
  background: var(--accent);
  transition: width 220ms ease;
}

.head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 9px 10px;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.brand {
  font-weight: 800;
  letter-spacing: 0.08em;
  font-size: 12px;
  color: #121519;
  background: var(--accent);
  padding: 2px 7px;
  border-radius: 5px;
  flex: 0 0 auto;
}
.pill {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 11px;
  color: var(--muted);
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 3px 9px;
}
.pill-text { overflow: hidden; text-overflow: ellipsis; }
.pill .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); flex: 0 0 auto; }
.pill .dot.ok { background: var(--ok); box-shadow: 0 0 6px rgba(52, 211, 153, 0.5); }
.pill .dot.warn { background: var(--warn); animation: flai-pulse 1.2s ease-in-out infinite; }
.pill .dot.bad { background: var(--bad); }

.head-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  min-width: 26px;
  height: 26px;
  padding: 0 6px;
  line-height: 1;
  font-size: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--card);
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease;
}
.icon-btn:hover { border-color: var(--accent); background: var(--card-alt); }
.icon-btn.accent { color: var(--accent); }
.icon-btn .badge {
  font-size: 10px;
  font-weight: 700;
  color: var(--accent);
}

.telemetry {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  padding: 6px 10px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.t-chip {
  font-size: 11px;
  color: var(--muted);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 1px 6px;
  font-variant-numeric: tabular-nums;
}
.t-chip b { color: var(--fg); font-weight: 600; }
.t-chip.vst { border-color: rgba(255, 140, 56, 0.35); color: var(--accent); cursor: pointer; }
.t-chip.vst:hover { background: var(--accent-dim); }

.chat-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.chat-select-btn {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 8px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 11.5px;
  color: var(--fg);
  cursor: pointer;
  text-align: left;
}
.chat-select-btn:hover { border-color: var(--accent); }
.chat-select-btn #chat-title { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 500; }
.chat-caret { color: var(--muted); font-size: 10px; flex: 0 0 auto; }
.chat-new-btn {
  flex: 0 0 auto;
  padding: 4px 8px;
  background: var(--accent-dim);
  border: 1px solid rgba(255, 140, 56, 0.45);
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent);
  cursor: pointer;
}
.chat-new-btn:hover { background: var(--accent); color: #121519; border-color: var(--accent); }
.plugin-row.chat-active { border-color: var(--accent); background: var(--accent-dim); }
.plugin-row.clickable { cursor: pointer; }
.plugin-row.clickable:hover { border-color: var(--accent); }

.icon-btn:focus-visible, .send:focus-visible, .card-btn:focus-visible,
.chip-btn:focus-visible, .tab-btn:focus-visible,
textarea:focus-visible, input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.banners { display: flex; flex-direction: column; gap: 4px; padding: 0 10px; flex: 0 0 auto; }
.banners:not(:empty) { padding-top: 8px; }
.banner {
  font-size: 12px;
  padding: 6px 9px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--card);
}
.banner.warn { border-color: var(--warn); color: var(--warn); }
.banner.bad { border-color: var(--bad); color: var(--bad); }

.log {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 12px 10px;
  display: flex;
  flex-direction: column;
  gap: 9px;
  scrollbar-width: thin;
  scrollbar-color: var(--border) transparent;
}
.log::-webkit-scrollbar { width: 6px; }
.log::-webkit-scrollbar-thumb { background: var(--border); border-radius: 999px; }

.welcome {
  margin: auto 0;
  padding: 14px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.welcome h2 { margin: 0; font-size: 14px; color: var(--fg); }
.welcome p { margin: 0; font-size: 12px; color: var(--muted); line-height: 1.45; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip-btn {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg);
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 11px;
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease;
}
.chip-btn:hover { border-color: var(--accent); background: var(--accent-dim); color: var(--accent); }

.msg {
  max-width: 92%;
  padding: 8px 11px;
  border-radius: 10px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.45;
}
.msg.user {
  align-self: flex-end;
  background: var(--accent);
  color: #121519;
  font-weight: 500;
  border-bottom-right-radius: 3px;
}
.msg.assistant {
  align-self: flex-start;
  background: var(--card);
  border: 1px solid var(--border);
  border-bottom-left-radius: 3px;
}
.msg.assistant code {
  font-family: Consolas, "Cascadia Mono", monospace;
  font-size: 11.5px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 1px 4px;
  color: var(--accent);
}
.msg.system {
  align-self: stretch;
  max-width: 100%;
  font-size: 11.5px;
  color: var(--muted);
  background: var(--bg);
  border-left: 2px solid var(--border);
  border-radius: 5px;
  padding: 5px 8px;
}
.msg.system.error { color: var(--bad); border-left-color: var(--bad); background: rgba(248, 113, 113, 0.08); }

.thinking {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 11px;
  border-radius: 999px;
  background: var(--card);
  border: 1px solid var(--border);
  color: var(--muted);
  font-size: 12px;
}
.thinking-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  animation: flai-pulse 1s ease-in-out infinite;
}
.stop-btn {
  margin-left: 4px;
  padding: 2px 7px;
  font-size: 11px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--card-alt);
  color: var(--fg);
  cursor: pointer;
}
.stop-btn:hover {
  border-color: var(--bad);
  color: var(--bad);
}

.card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 9px;
  padding: 9px 10px;
  font-size: 12px;
}
.card h3 { margin: 0; font-size: 12.5px; font-weight: 600; }
.card.plan { border-left: 3px solid var(--accent); }
.plan-head { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.plan-head .seed { margin-left: auto; color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.plan-progress {
  margin-top: 7px;
  height: 4px;
  border-radius: 999px;
  background: var(--bg);
  overflow: hidden;
}
.plan-progress-bar {
  height: 100%;
  width: 0%;
  background: var(--accent);
  transition: width 180ms ease, background 180ms ease;
}
.plan-progress-bar.done { background: var(--ok); }
.plan-progress-bar.failed { background: var(--bad); }

.plan-items { margin: 8px 0; padding-left: 0; list-style: none; display: flex; flex-direction: column; gap: 5px; }
.plan-item {
  display: grid;
  grid-template-columns: auto 16px 1fr;
  gap: 2px 6px;
  align-items: start;
  padding: 4px 6px;
  border-radius: 6px;
  background: var(--bg);
}
.plan-item input[type="checkbox"] { margin: 3px 0 0; accent-color: var(--accent); }
.plan-item .step-icon {
  font-size: 11px;
  text-align: center;
  color: var(--muted);
  line-height: 1.5;
}
.plan-item[data-status="running"] .step-icon { color: var(--warn); }
.plan-item[data-status="done"] .step-icon { color: var(--ok); }
.plan-item[data-status="failed"] .step-icon { color: var(--bad); }
.plan-item .title { font-weight: 500; overflow-wrap: anywhere; }
.plan-item .meta { display: flex; gap: 6px; flex-wrap: wrap; color: var(--muted); font-size: 10.5px; font-family: Consolas, "Cascadia Mono", monospace; }
.plan-item .danger { color: var(--warn); font-family: inherit; font-weight: 600; }

.plan-item textarea {
  width: 100%;
  margin-top: 4px;
  min-height: 52px;
  resize: vertical;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 4px 6px;
  font: 11px/1.4 Consolas, "Cascadia Mono", monospace;
}
.plan-item textarea.invalid { border-color: var(--bad); }
.plan-item .json-error { color: var(--bad); font-size: 11px; }
.plan-item .json-error:empty { display: none; }
.plan-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-top: 6px; }
.card-btn {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px 10px;
  background: var(--bg);
  cursor: pointer;
  font-size: 11.5px;
}
.card-btn:hover:not(:disabled) { border-color: var(--accent); }
.card-btn.primary { background: var(--accent); border-color: var(--accent); color: #121519; font-weight: 600; }
.card-btn:disabled { opacity: 0.5; cursor: default; }
.card-btn[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
.plan-state { color: var(--muted); font-size: 11px; }

.card.tool {
  border-left: 3px solid var(--border);
  padding: 6px 9px;
}
.card.tool[data-status="running"] { border-left-color: var(--warn); }
.card.tool[data-status="done"] { border-left-color: var(--ok); }
.card.tool[data-status="failed"] { border-left-color: var(--bad); }
.tool-head { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.tool-name { font-weight: 600; font-family: Consolas, "Cascadia Mono", monospace; font-size: 11.5px; overflow-wrap: anywhere; }
.tool-status { font-size: 11px; color: var(--muted); }
.card.tool[data-status="running"] .tool-status { color: var(--warn); }
.card.tool[data-status="done"] .tool-status { color: var(--ok); }
.card.tool[data-status="failed"] .tool-status { color: var(--bad); }
.tool-time { margin-left: auto; color: var(--muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.tool-toggle {
  margin-left: 4px;
  border: 1px solid var(--border);
  background: var(--bg);
  border-radius: 4px;
  padding: 1px 6px;
  font-size: 10.5px;
  color: var(--muted);
  cursor: pointer;
}
.tool-toggle:hover { border-color: var(--accent); color: var(--fg); }
.tool-detail { margin-top: 4px; color: var(--muted); font-size: 11.5px; white-space: pre-wrap; overflow-wrap: anywhere; }
.tool-detail:empty { display: none; }
.tool-args, .tool-json {
  display: block;
  margin-top: 5px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: 11px/1.4 Consolas, "Cascadia Mono", monospace;
  color: var(--muted);
  background: var(--bg);
  border-radius: 5px;
  padding: 5px 7px;
  max-height: 150px;
  overflow: auto;
}
.tool-json[hidden] { display: none; }

.settings-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.58);
  display: none;
  align-items: center;
  justify-content: center;
  z-index: 20;
  padding: 10px;
}
.settings-backdrop.open { display: flex; }
.settings-card {
  background: var(--card);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px;
  width: 100%;
  max-width: 360px;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
}
.settings-card h2 { margin: 0 0 10px; font-size: 14px; display: flex; align-items: center; justify-content: space-between; }
.settings-card label { display: block; margin: 8px 0 4px; font-size: 11.5px; color: var(--muted); }
.settings-card input, .settings-card textarea, .settings-card select {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--fg);
}
.settings-card select { margin-top: 5px; cursor: pointer; }
.settings-card textarea { min-height: 68px; resize: vertical; font: 12px/1.4 Consolas, "Cascadia Mono", monospace; }
.auth-seg { display: flex; gap: 4px; margin-bottom: 10px; background: var(--bg); padding: 3px; border-radius: 7px; border: 1px solid var(--border); }
.auth-seg button {
  flex: 1;
  border: 0;
  border-radius: 5px;
  padding: 5px 8px;
  font-size: 11.5px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.auth-seg button[aria-pressed="true"] { background: var(--accent); color: #121519; font-weight: 600; }
.codex-box {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 9px 10px;
  margin-bottom: 8px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.codex-status { font-size: 12px; color: var(--fg); display: flex; align-items: center; gap: 6px; }
.codex-status .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); }
.codex-status .dot.ok { background: var(--ok); }
.codex-status .dot.bad { background: var(--bad); }
.skill-form { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--border); }
.plugin-del {
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--bad);
  border-radius: 5px;
  padding: 3px 7px;
  font-size: 11px;
  cursor: pointer;
}
.plugin-del:hover { border-color: var(--bad); }
.settings-row { display: flex; gap: 8px; margin-top: 10px; }
.settings-row button {
  flex: 1;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  cursor: pointer;
}
.settings-row button:hover { border-color: var(--accent); }
.settings-row button.primary { background: var(--accent); border-color: var(--accent); color: #121519; font-weight: 600; }

.tabs { display: flex; gap: 4px; margin: 8px 0; flex-wrap: wrap; }
.tab-btn {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--muted);
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 11px;
  cursor: pointer;
}
.tab-btn[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); background: var(--accent-dim); }
.plugins-list {
  flex: 1 1 auto;
  min-height: 160px;
  max-height: 48vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 4px;
  padding-right: 2px;
}
.plugin-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
}
.plugin-info { flex: 1 1 auto; min-width: 0; }
.plugin-name { font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.plugin-meta { font-size: 10.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.plugin-badge {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--border);
  color: var(--muted);
  flex: 0 0 auto;
}
.plugin-badge.custom { border-color: rgba(255, 140, 56, 0.45); color: var(--accent); background: var(--accent-dim); }
.plugin-add {
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--fg);
  border-radius: 5px;
  padding: 3px 8px;
  font-size: 11px;
  cursor: pointer;
  flex: 0 0 auto;
}
.plugin-add:hover { border-color: var(--accent); color: var(--accent); }

.slash {
  flex: 0 0 auto;
  margin: 0 10px 6px;
  max-height: 190px;
  overflow-y: auto;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 8px;
}
.slash[hidden] { display: none; }
.slash-item {
  display: flex;
  gap: 8px;
  align-items: baseline;
  width: 100%;
  padding: 6px 9px;
  border: 0;
  background: none;
  text-align: left;
  cursor: pointer;
}
.slash-item[aria-selected="true"] { background: var(--bg); outline: 1px solid var(--accent); outline-offset: -1px; }
.slash-item .cmd { font-family: Consolas, "Cascadia Mono", monospace; color: var(--accent); font-weight: 600; }
.slash-item .hint { color: var(--muted); font-size: 11px; }

.composer {
  flex: 0 0 auto;
  background: var(--bg);
  border-top: 1px solid var(--border);
  padding: 8px 10px 9px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.attach-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.attach-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 3px 6px;
  border-radius: 6px;
  background: var(--card);
  border: 1px solid var(--border);
  font-size: 11px;
}
.attach-thumb {
  width: 22px;
  height: 22px;
  border-radius: 4px;
  object-fit: cover;
  flex: 0 0 auto;
}
.attach-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 165px;
  font-weight: 500;
}
.attach-del {
  border: 0;
  background: none;
  color: var(--muted);
  cursor: pointer;
  padding: 0 2px;
  font-size: 11px;
}
.attach-del:hover { color: var(--bad); }
.msg-atts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.msg-att-img {
  max-width: 180px;
  max-height: 120px;
  border-radius: 6px;
  border: 1px solid var(--border);
  object-fit: cover;
}
.msg-att-chip {
  font-size: 10.5px;
  padding: 2px 7px;
  border-radius: 5px;
  background: var(--bg);
  border: 1px solid var(--border);
  color: var(--fg);
}
.drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 40;
  background: rgba(18, 21, 25, 0.88);
  border: 2px dashed var(--accent);
  border-radius: 8px;
  margin: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 20px;
  font-size: 13px;
  font-weight: 600;
  color: var(--accent);
  pointer-events: none;
}
.composer textarea {
  width: 100%;
  min-height: 48px;
  max-height: 140px;
  resize: vertical;
  background: var(--card);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 7px 9px;
}
.composer textarea::placeholder { color: var(--muted); }
.composer textarea:disabled { opacity: 0.6; }
.row { display: flex; align-items: center; gap: 8px; }
.count { color: var(--muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.hint { color: var(--muted); font-size: 10px; flex: 1 1 auto; text-align: right; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.send {
  border: 1px solid var(--accent);
  background: var(--accent);
  color: #121519;
  font-weight: 600;
  border-radius: 6px;
  padding: 5px 12px;
  cursor: pointer;
}
.send:disabled { opacity: 0.55; cursor: default; }

@media (prefers-reduced-motion: no-preference) {
  .msg, .card { animation: flai-in 140ms ease-out; }
  @keyframes flai-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: none; } }
  @keyframes flai-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
}
`;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  attrs?: Record<string, string>,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  }
  return node;
}

function renderInlineMarkdown(text: string): string {
  const escaped = escapeHtml(text);
  return escaped
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>');
}

function boot(): void {
  if (document.getElementById('flai-root')) return;

  const host = el('div', '', { id: 'flai-root' });
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = el('style');
  style.textContent = CSS;
  const root = el('div', '', { id: 'flai-root' });
  root.classList.add('flai-root-node');
  const panel = el('div', 'panel');
  panel.innerHTML = `
    <header class="head">
      <span class="brand">FLAI</span>
      <div class="pill" role="status" aria-live="polite" aria-label="Состояние моста">
        <span class="dot bad"></span><span class="pill-text">нет конфигурации</span>
      </div>
      <div class="head-actions">
        <button class="icon-btn accent" id="play-btn" type="button" aria-label="Старт" title="Play (Pattern)">▶</button>
        <button class="icon-btn" id="stop-btn" type="button" aria-label="Стоп" title="Stop">■</button>
        <button class="icon-btn" id="undo-btn" type="button" aria-label="Отменить шаг" title="Откат (Undo)">↩</button>
        <button class="icon-btn" id="meter-btn" type="button" aria-pressed="false" aria-label="Живой анализатор звука" title="Живой анализатор LUFS / Спектр">🎧</button>
        <button class="icon-btn" id="plugins-btn" type="button" aria-label="Плагины и VST" title="Плагины / VST">VST<span class="badge" id="plugins-badge"></span></button>
        <button class="icon-btn" id="skills-btn" type="button" aria-label="Скиллы продюсера" title="Скиллы">Скиллы</button>
        <button class="icon-btn" id="settings" type="button" aria-label="Настройки" title="Настройки LLM">⚙</button>
        <button class="icon-btn" id="collapse" type="button" aria-label="Свернуть панель" title="Свернуть">−</button>
      </div>
    </header>
    <div class="telemetry" id="telemetry">
      <span class="t-chip">BPM: <b id="t-bpm">—</b></span>
      <span class="t-chip">Каналы: <b id="t-ch">—</b></span>
      <span class="t-chip">Стиль: <b id="t-style">авто</b></span>
      <span class="t-chip">Тон: <b id="t-key">авто</b></span>
      <button class="t-chip vst" id="t-vst" type="button" title="Открыть каталог плагинов">Плагины: <b id="t-plugins">—</b></button>
    </div>
    <div class="meter-bar" id="meter-bar" hidden>
      <div class="meter-stats">
        <span>LUFS: <b id="m-lufs">—</b> · Peak: <b id="m-peak">—</b></span>
        <span class="meter-phase"><span class="meter-phase-dot" id="m-phase-dot"></span>Фаза: <b id="m-corr">—</b></span>
      </div>
      <div class="meter-bands">
        <div class="meter-col"><div class="meter-col-track"><div class="meter-col-fill" id="m-b-sub"></div></div><span class="meter-col-lbl">Sub</span></div>
        <div class="meter-col"><div class="meter-col-track"><div class="meter-col-fill" id="m-b-bass"></div></div><span class="meter-col-lbl">Bas</span></div>
        <div class="meter-col"><div class="meter-col-track"><div class="meter-col-fill" id="m-b-lowmid"></div></div><span class="meter-col-lbl">LM</span></div>
        <div class="meter-col"><div class="meter-col-track"><div class="meter-col-fill" id="m-b-mid"></div></div><span class="meter-col-lbl">Mid</span></div>
        <div class="meter-col"><div class="meter-col-track"><div class="meter-col-fill" id="m-b-pres"></div></div><span class="meter-col-lbl">Prs</span></div>
        <div class="meter-col"><div class="meter-col-track"><div class="meter-col-fill" id="m-b-air"></div></div><span class="meter-col-lbl">Air</span></div>
      </div>
    </div>
    <div class="chat-bar" id="chat-bar">
      <button class="chat-select-btn" id="chats-btn" type="button" title="История сохранённых чатов">
        <span id="chat-title">Новый чат</span>
        <span class="chat-caret">▾</span>
      </button>
      <button class="chat-new-btn" id="new-chat-btn" type="button" title="Создать новый чат">+ Новый чат</button>
    </div>
    <div class="studio-bar" id="studio-bar">
      <button class="studio-btn" id="sb-fulltrack" type="button" title="Собрать полный трек 64 такта">Полный трек</button>
      <button class="studio-btn" id="sb-automix" type="button" title="Авто-сведение и живой критик">Авто-сведение</button>
      <button class="studio-btn" id="sb-vocal" type="button" title="Подбор аккордов под вокал + бит">Вокал → Бит</button>
      <button class="studio-btn" id="sb-sidechain" type="button" title="Настроить сайдчейн Kick → 808">Сайдчейн 808</button>
      <button class="studio-btn" id="sb-chains" type="button" title="Сохранённые цепи микшера">Цепочки</button>
    </div>
    <div class="progress-wrap" id="progress-wrap" hidden>
      <div class="progress-head">
        <span id="progress-label">Выполняю…</span>
        <span class="progress-pct" id="progress-pct">0%</span>
      </div>
      <div class="progress-track"><div class="progress-fill" id="progress-fill"></div></div>
    </div>
    <div class="banners" id="banners"></div>
    <main class="log" id="log" role="log" aria-live="polite" aria-label="Чат с агентом"></main>
    <div class="settings-backdrop" id="settings-backdrop" hidden>
      <div class="settings-card" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <h2 id="settings-title">Подключение модели</h2>
        <div class="auth-seg" role="group" aria-label="Способ авторизации">
          <button id="auth-codex-tab" type="button" aria-pressed="false">OpenAI Codex</button>
          <button id="auth-key-tab" type="button" aria-pressed="true">API ключ</button>
        </div>
        <div class="codex-box" id="codex-box" hidden>
          <div class="codex-status"><span class="dot" id="codex-dot"></span><span id="codex-label">Проверка…</span></div>
          <div class="settings-row" style="margin-top:0">
            <button id="codex-login" class="primary" type="button">Войти через Codex</button>
            <button id="codex-import" type="button" title="Подхватить токен из ~/.codex/auth.json">Из ~/.codex</button>
          </div>
          <div class="settings-row" style="margin-top:0">
            <button id="codex-logout" type="button">Выйти из Codex</button>
          </div>
        </div>
        <div id="apikey-box">
          <label>Base URL <input id="s-baseUrl" type="url" placeholder="https://api.openai.com/v1"></label>
          <label>API ключ <input id="s-apiKey" type="password" placeholder="sk-… (оставь пустым, чтобы не менять)"></label>
        </div>
        <label>Модель
          <input id="s-model" list="s-models" placeholder="Выбери или впиши модель">
          <select id="s-model-select" aria-label="Список доступных моделей" hidden></select>
        </label>
        <datalist id="s-models"></datalist>
        <label>Температура</label>
        <div class="auth-seg" role="group" aria-label="Режим температуры">
          <button id="temp-auto-tab" type="button" aria-pressed="true">Авто</button>
          <button id="temp-manual-tab" type="button" aria-pressed="false">Вручную</button>
        </div>
        <p id="temp-auto-hint" class="hint" style="text-align:left;margin:-4px 0 6px">Авто: 0.85 для мелодий и битов, 0.25 для сведения и точных правок</p>
        <input id="s-temperature" type="number" min="0" max="2" step="0.1" hidden>
        <label>Размышление (Reasoning)</label>
        <div class="auth-seg" id="reasoning-seg" role="group" aria-label="Уровень размышления">
          <button type="button" data-reasoning="auto" aria-pressed="true">Авто</button>
          <button type="button" data-reasoning="low" aria-pressed="false">Low</button>
          <button type="button" data-reasoning="medium" aria-pressed="false">Med</button>
          <button type="button" data-reasoning="high" aria-pressed="false">High</button>
          <button type="button" data-reasoning="max" aria-pressed="false">Max</button>
        </div>
        <p id="reasoning-hint" class="hint" style="text-align:left;margin:-4px 0 6px">Авто: уровень размышления по умолчанию модели</p>
        <label>Папки с драм-китами / сэмплами
          <textarea id="s-sampleDirs" rows="2" placeholder="По одной папке на строку, напр.: D:\DrumKits\Phonk"></textarea>
        </label>
        <div class="settings-row">
          <button id="s-scan" type="button">Сканировать модели</button>
          <button id="s-save" class="primary" type="button">Сохранить</button>
        </div>
        <div class="settings-row">
          <button id="s-close" type="button">Закрыть</button>
        </div>
        <p id="s-status" class="hint"></p>
      </div>
    </div>
    <div class="settings-backdrop" id="skills-backdrop" hidden>
      <div class="settings-card" role="dialog" aria-modal="true" aria-labelledby="skills-title">
        <h2 id="skills-title"><span>Скиллы продюсера</span><span id="sk-summary" class="hint"></span></h2>
        <div class="plugins-list" id="sk-list"></div>
        <div class="skill-form">
          <input id="sk-name" type="text" placeholder="Имя скилла (например: uk-drill-mix)">
          <input id="sk-url" type="url" placeholder="HTTPS URL на SKILL.md (или напиши текст ниже)">
          <textarea id="sk-content" placeholder="Инструкция скилла в Markdown…"></textarea>
          <div class="settings-row" style="margin-top:0">
            <button id="sk-install" class="primary" type="button">Установить скилл</button>
            <button id="sk-close" type="button">Закрыть</button>
          </div>
          <p id="sk-status" class="hint"></p>
        </div>
      </div>
    </div>
    <div class="settings-backdrop" id="plugins-backdrop" hidden>
      <div class="settings-card" role="dialog" aria-modal="true" aria-labelledby="plugins-title">
        <h2 id="plugins-title"><span>Плагины FL и VST</span><span id="p-summary" class="hint"></span></h2>
        <input id="p-search" type="search" placeholder="Поиск (Serum, FabFilter, Valhalla, FLEX…)">
        <div class="tabs">
          <button class="tab-btn" type="button" data-filter="all" aria-pressed="true">Все</button>
          <button class="tab-btn" type="button" data-filter="custom" aria-pressed="false">VST / Кастом</button>
          <button class="tab-btn" type="button" data-filter="generator" aria-pressed="false">Синты</button>
          <button class="tab-btn" type="button" data-filter="effect" aria-pressed="false">Эффекты</button>
        </div>
        <div class="plugins-list" id="p-list"></div>
        <div class="settings-row">
          <button id="p-refresh" type="button">Обновить базу</button>
          <button id="p-close" type="button">Закрыть</button>
        </div>
      </div>
    </div>
    <div class="settings-backdrop" id="chats-backdrop" hidden>
      <div class="settings-card" role="dialog" aria-modal="true" aria-labelledby="chats-title">
        <h2 id="chats-title"><span>История чатов</span><span id="ch-summary" class="hint"></span></h2>
        <div class="plugins-list" id="ch-list"></div>
        <div class="settings-row">
          <button id="ch-new" class="primary" type="button">+ Новый чат</button>
          <button id="ch-close" type="button">Закрыть</button>
        </div>
      </div>
    </div>
    <div class="settings-backdrop" id="chains-backdrop" hidden>
      <div class="settings-card" role="dialog" aria-modal="true" aria-labelledby="chains-title">
        <h2 id="chains-title"><span>Мои цепочки и звук</span><span id="chn-summary" class="hint"></span></h2>
        <label>Целевая дорожка для применения
          <input id="chn-apply-target" type="text" value="Master" placeholder="Master, Vocal, Lead или номер (1…125)">
        </label>
        <div class="plugins-list" id="chn-list"></div>
        <div class="skill-form">
          <input id="chn-name" type="text" placeholder="Название новой цепи (напр.: Мой вокал Yeat)">
          <div style="display:flex;gap:6px">
            <input id="chn-save-target" type="text" value="Master" placeholder="Дорожка-источник (Master, 5…)" style="flex:1">
            <select id="chn-kind" aria-label="Тип цепочки">
              <option value="mixer">Mixer</option>
              <option value="vocal">Vocal</option>
              <option value="master">Master</option>
            </select>
          </div>
          <div class="settings-row" style="margin-top:0">
            <button id="chn-save" class="primary" type="button">Запомнить цепь</button>
            <button id="chn-close" type="button">Закрыть</button>
          </div>
          <p id="chn-status" class="hint"></p>
        </div>
      </div>
    </div>
    <div class="drop-overlay" id="drop-overlay" hidden>Перетащи фото, музыку (WAV/MP3/FLAC), MIDI (.mid) или текст сюда</div>
    <div class="slash" id="slash" role="listbox" aria-label="Слэш-команды" hidden></div>
    <footer class="composer">
      <div class="attach-strip" id="attach-strip" hidden></div>
      <input id="file-input" type="file" multiple accept="image/*,audio/*,.mid,.midi,.txt,.md,.json,.lrc,.csv,.py" hidden>
      <label class="sr-only" for="input">Сообщение агенту</label>
      <textarea id="input" rows="2" maxlength="${MAX_INPUT_CHARS}" placeholder="Напиши запрос или перетащи фото / музыку / MIDI / вокал…" aria-describedby="hint" role="combobox" aria-autocomplete="list" aria-haspopup="listbox" aria-controls="slash" aria-expanded="false"></textarea>
      <div class="row">
        <span class="count" id="count">0/${MAX_INPUT_CHARS}</span>
        <span class="hint" id="hint">Enter — отправить · / — команды · Ctrl+V фото</span>
        <button class="icon-btn" id="attach-btn" type="button" title="Прикрепить фото, аудио (WAV/MP3), MIDI или текст" aria-label="Прикрепить файл">📎</button>
        <button class="send" id="send" type="button">Отправить</button>
      </div>
    </footer>`;
  root.append(panel);
  shadow.append(style, root);
  document.documentElement.append(host);

  const $ = <T extends HTMLElement>(id: string): T => {
    const node = shadow.getElementById(id);
    if (!node) throw new Error(`ui: missing #${id}`);
    return node as T;
  };

  const log = $<HTMLElement>('log');
  const banners = $<HTMLElement>('banners');
  const slash = $<HTMLElement>('slash');
  const input = $<HTMLTextAreaElement>('input');
  const sendBtn = $<HTMLButtonElement>('send');
  const attachBtn = $<HTMLButtonElement>('attach-btn');
  const fileInput = $<HTMLInputElement>('file-input');
  const attachStrip = $<HTMLElement>('attach-strip');
  const dropOverlay = $<HTMLElement>('drop-overlay');
  const count = $<HTMLElement>('count');
  const collapseBtn = $<HTMLButtonElement>('collapse');
  const playBtn = $<HTMLButtonElement>('play-btn');
  const stopBtn = $<HTMLButtonElement>('stop-btn');
  const undoBtn = $<HTMLButtonElement>('undo-btn');
  const pluginsBtn = $<HTMLButtonElement>('plugins-btn');
  const pluginsBadge = $<HTMLElement>('plugins-badge');
  const skillsBtn = $<HTMLButtonElement>('skills-btn');
  const settingsBtn = $<HTMLButtonElement>('settings');
  const settingsBackdrop = $<HTMLElement>('settings-backdrop');
  const authCodexTab = $<HTMLButtonElement>('auth-codex-tab');
  const authKeyTab = $<HTMLButtonElement>('auth-key-tab');
  const codexBox = $<HTMLElement>('codex-box');
  const codexDot = $<HTMLElement>('codex-dot');
  const codexLabel = $<HTMLElement>('codex-label');
  const codexLoginBtn = $<HTMLButtonElement>('codex-login');
  const codexImportBtn = $<HTMLButtonElement>('codex-import');
  const codexLogoutBtn = $<HTMLButtonElement>('codex-logout');
  const apiKeyBox = $<HTMLElement>('apikey-box');
  const sBaseUrl = $<HTMLInputElement>('s-baseUrl');
  const sApiKey = $<HTMLInputElement>('s-apiKey');
  const sModel = $<HTMLInputElement>('s-model');
  const sModelSelect = $<HTMLSelectElement>('s-model-select');
  const sModels = $<HTMLDataListElement>('s-models');
  const tempAutoTab = $<HTMLButtonElement>('temp-auto-tab');
  const tempManualTab = $<HTMLButtonElement>('temp-manual-tab');
  const tempAutoHint = $<HTMLElement>('temp-auto-hint');
  const sTemperature = $<HTMLInputElement>('s-temperature');
  const reasoningSeg = $<HTMLElement>('reasoning-seg');
  const reasoningHint = $<HTMLElement>('reasoning-hint');
  const sSampleDirs = $<HTMLTextAreaElement>('s-sampleDirs');
  const sScan = $<HTMLButtonElement>('s-scan');
  const sSave = $<HTMLButtonElement>('s-save');
  const sClose = $<HTMLButtonElement>('s-close');
  const sStatus = $<HTMLElement>('s-status');

  const skillsBackdrop = $<HTMLElement>('skills-backdrop');
  const skSummary = $<HTMLElement>('sk-summary');
  const skList = $<HTMLElement>('sk-list');
  const skName = $<HTMLInputElement>('sk-name');
  const skUrl = $<HTMLInputElement>('sk-url');
  const skContent = $<HTMLTextAreaElement>('sk-content');
  const skInstall = $<HTMLButtonElement>('sk-install');
  const skClose = $<HTMLButtonElement>('sk-close');
  const skStatus = $<HTMLElement>('sk-status');

  const pluginsBackdrop = $<HTMLElement>('plugins-backdrop');
  const pSearch = $<HTMLInputElement>('p-search');
  const pList = $<HTMLElement>('p-list');
  const pSummary = $<HTMLElement>('p-summary');
  const pRefresh = $<HTMLButtonElement>('p-refresh');
  const pClose = $<HTMLButtonElement>('p-close');
  const chatsBtn = $<HTMLButtonElement>('chats-btn');
  const chatTitleEl = $<HTMLElement>('chat-title');
  const newChatBtn = $<HTMLButtonElement>('new-chat-btn');
  const chatsBackdrop = $<HTMLElement>('chats-backdrop');
  const chSummary = $<HTMLElement>('ch-summary');
  const chList = $<HTMLElement>('ch-list');
  const chNew = $<HTMLButtonElement>('ch-new');
  const chClose = $<HTMLButtonElement>('ch-close');
  const tBpm = $<HTMLElement>('t-bpm');
  const tCh = $<HTMLElement>('t-ch');
  const tStyle = $<HTMLElement>('t-style');
  const tKey = $<HTMLElement>('t-key');
  const tVst = $<HTMLButtonElement>('t-vst');
  const tPlugins = $<HTMLElement>('t-plugins');
  const meterBtn = $<HTMLButtonElement>('meter-btn');
  const meterBar = $<HTMLElement>('meter-bar');
  const mLufs = $<HTMLElement>('m-lufs');
  const mPeak = $<HTMLElement>('m-peak');
  const mPhaseDot = $<HTMLElement>('m-phase-dot');
  const mCorr = $<HTMLElement>('m-corr');
  const mBands = {
    sub: $<HTMLElement>('m-b-sub'),
    bass: $<HTMLElement>('m-b-bass'),
    lowmid: $<HTMLElement>('m-b-lowmid'),
    mid: $<HTMLElement>('m-b-mid'),
    pres: $<HTMLElement>('m-b-pres'),
    air: $<HTMLElement>('m-b-air'),
  };
  const sbFullTrack = $<HTMLButtonElement>('sb-fulltrack');
  const sbAutomix = $<HTMLButtonElement>('sb-automix');
  const sbVocal = $<HTMLButtonElement>('sb-vocal');
  const sbSidechain = $<HTMLButtonElement>('sb-sidechain');
  const sbChains = $<HTMLButtonElement>('sb-chains');
  const progressWrap = $<HTMLElement>('progress-wrap');
  const progressLabel = $<HTMLElement>('progress-label');
  const progressPct = $<HTMLElement>('progress-pct');
  const progressFill = $<HTMLElement>('progress-fill');
  const chainsBackdrop = $<HTMLElement>('chains-backdrop');
  const chnSummary = $<HTMLElement>('chn-summary');
  const chnApplyTarget = $<HTMLInputElement>('chn-apply-target');
  const chnList = $<HTMLElement>('chn-list');
  const chnName = $<HTMLInputElement>('chn-name');
  const chnSaveTarget = $<HTMLInputElement>('chn-save-target');
  const chnKind = $<HTMLSelectElement>('chn-kind');
  const chnSaveBtn = $<HTMLButtonElement>('chn-save');
  const chnCloseBtn = $<HTMLButtonElement>('chn-close');
  const chnStatus = $<HTMLElement>('chn-status');

  const pill = panel.querySelector<HTMLElement>('.pill');
  const pillText = panel.querySelector<HTMLElement>('.pill-text');
  const pillDot = panel.querySelector<HTMLElement>('.dot');

  let cfg: UiCfg | null = parseCfg(window.__FLAI_CFG);
  let es: EventSource | null = null;
  let reconnectTimer: number | null = null;
  let healthTimer: number | null = null;
  let authFailed = false;
  let autoScroll = true;
  let streamBubble: HTMLElement | null = null;
  let thinkingNode: HTMLElement | null = null;
  let welcomeNode: HTMLElement | null = null;
  let plan: Plan | null = null;
  let planUi: {
    card: HTMLElement;
    bar: HTMLElement;
    state: HTMLElement;
    itemRows: Map<string, { li: HTMLElement; icon: HTMLElement }>;
    total: number;
  } | null = null;
  let slashItems: SlashCommand[] = [];
  let slashIndex = 0;
  let sending = false;
  let bridge: BridgeStatus | null = null;
  let inventoryEntries: InventoryEntry[] = [];
  let pluginFilter: 'all' | 'custom' | 'generator' | 'effect' = 'all';
  let activeChatId: string | null = null;
  let savedChats: ChatSummaryEntry[] = [];
  let chatsHydrated = false;
  let pendingAttachments: UploadAttachmentUi[] = [];
  let dragDepth = 0;
  const bannerNodes = new Map<string, HTMLElement>();
  const toolCards = new Map<string, { card: HTMLElement; status: HTMLElement; detail: HTMLElement; json: HTMLElement }>();

  const base = (): string => (cfg ? `http://127.0.0.1:${cfg.port}` : '');

  function removeWelcome(): void {
    if (welcomeNode) {
      welcomeNode.remove();
      welcomeNode = null;
    }
  }

  function showWelcome(): void {
    if (welcomeNode || log.children.length > 0) return;
    const box = el('section', 'welcome');
    const h = el('h2');
    h.textContent = 'FLAI · ИИ-продюсер внутри FL Studio';
    const p = el('p');
    p.textContent = 'Напиши, какой бит собрать, какие VST/VST3/CLAP плагины подключить или что поменять в миксе. Можно задать вопрос или выбрать быстрый старт:';
    const chips = el('div', 'chips');
    for (const quick of QUICK_PROMPTS) {
      const btn = el('button', 'chip-btn', { type: 'button' });
      btn.textContent = quick.label;
      btn.addEventListener('click', () => {
        input.value = quick.prompt;
        updateCount();
        void sendMessage();
      });
      chips.append(btn);
    }
    box.append(h, p, chips);
    welcomeNode = box;
    log.append(box);
  }

  function setThinking(text: string | null): void {
    if (!text) {
      if (thinkingNode) {
        thinkingNode.remove();
        thinkingNode = null;
      }
      return;
    }
    removeWelcome();
    if (!thinkingNode) {
      thinkingNode = el('div', 'thinking');
      const dot = el('span', 'thinking-dot');
      const label = el('span', 'thinking-text');
      const stopBtn = el('button', 'stop-btn', { type: 'button', title: 'Остановить генерацию' });
      stopBtn.textContent = '■ Стоп';
      stopBtn.addEventListener('click', () => {
        stopBtn.disabled = true;
        stopBtn.textContent = '…';
        void api('/chat/cancel', { method: 'POST', body: '{}' }).finally(() => {
          setThinking(null);
        });
      });
      thinkingNode.append(dot, label, stopBtn);
      log.append(thinkingNode);
    }
    const label = thinkingNode.querySelector('.thinking-text');
    if (label) label.textContent = text;
    scrollToEnd();
  }

  function setBanner(id: string, text: string, tone: 'warn' | 'bad'): void {
    let node = bannerNodes.get(id);
    if (!node) {
      node = el('div', `banner ${tone}`);
      node.setAttribute('role', 'alert');
      bannerNodes.set(id, node);
      banners.append(node);
    }
    node.className = `banner ${tone}`;
    node.textContent = text;
  }

  function clearBanner(id: string): void {
    const node = bannerNodes.get(id);
    if (!node) return;
    node.remove();
    bannerNodes.delete(id);
  }

  function updatePill(): void {
    if (!pill || !pillText || !pillDot) return;
    if (!cfg) {
      pillText.textContent = 'нет конфигурации';
      pillDot.className = 'dot bad';
      return;
    }
    if (authFailed) {
      pillText.textContent = 'токен отклонён';
      pillDot.className = 'dot bad';
      return;
    }
    const state = bridge?.state;
    const parts = [statusLabel(state)];
    const flVersion = bridge?.flVersion ?? cfg.version;
    if (flVersion) parts.push(`FL ${flVersion}`);
    if (typeof bridge?.tempo === 'number') parts.push(`${bridge.tempo} BPM`);
    pillText.textContent = parts.join(' · ');
    pillDot.className = `dot ${statusTone(state)}`;

    tBpm.textContent = typeof bridge?.tempo === 'number' ? String(bridge.tempo) : '—';
    tCh.textContent = typeof bridge?.channels === 'number' ? String(bridge.channels) : '—';
    tStyle.textContent = bridge?.style || 'авто';
    tKey.textContent = bridge?.key || 'авто';
    if (typeof bridge?.plugins === 'number') {
      const custom = typeof bridge?.customPlugins === 'number' ? bridge.customPlugins : 0;
      tPlugins.textContent = custom > 0 ? `${bridge.plugins} (${custom} VST)` : String(bridge.plugins);
      pluginsBadge.textContent = custom > 0 ? `·${custom}` : '';
    } else {
      tPlugins.textContent = '—';
      pluginsBadge.textContent = '';
    }
  }

  function scrollToEnd(): void {
    if (autoScroll) log.scrollTop = log.scrollHeight;
  }

  function uploadUrlFor(id: string): string {
    return cfg ? `${base()}/uploads/${encodeURIComponent(id)}?token=${encodeURIComponent(cfg.token)}` : '';
  }

  function appendMessage(
    kind: 'user' | 'assistant' | 'system' | 'error',
    text = '',
    attachments?: UploadAttachmentUi[],
  ): HTMLElement {
    removeWelcome();
    const node = el('div', `msg ${kind === 'error' ? 'system error' : kind}`);
    if (kind === 'assistant') {
      node.innerHTML = renderInlineMarkdown(text);
    } else {
      node.textContent = text;
    }
    if (attachments && attachments.length > 0) {
      const wrap = el('div', 'msg-atts');
      for (const att of attachments) {
        if (att.kind === 'image') {
          const img = el('img', 'msg-att-img', { src: uploadUrlFor(att.id), alt: att.name, title: att.summary ?? att.name });
          wrap.append(img);
        } else {
          const badge = el('span', 'msg-att-chip', { title: att.summary ?? att.name });
          const icon = att.kind === 'audio' ? '🎵' : att.kind === 'midi' ? '🎹' : '📄';
          badge.textContent = `${icon} ${att.name}${att.summary ? ` · ${att.summary}` : ''}`;
          wrap.append(badge);
        }
      }
      node.append(wrap);
    }
    log.append(node);
    scrollToEnd();
    return node;
  }

  function appendToolCard(itemId: string, name: string, args: unknown): HTMLElement {
    removeWelcome();
    const existing = toolCards.get(itemId);
    if (existing) return existing.card;
    const card = el('section', 'card tool', { 'data-status': 'running', 'aria-label': `Инструмент ${name}` });
    const head = el('div', 'tool-head');
    const nameEl = el('span', 'tool-name');
    nameEl.textContent = name;
    const status = el('span', 'tool-status');
    status.textContent = 'выполняется';
    const time = el('span', 'tool-time');
    time.textContent = formatClock(Date.now());
    const toggle = el('button', 'tool-toggle', { type: 'button', 'aria-expanded': 'false' });
    toggle.textContent = 'JSON';
    head.append(nameEl, status, time, toggle);

    const json = el('pre', 'tool-json');
    json.hidden = true;
    json.textContent = formatArgs(args);
    toggle.addEventListener('click', () => {
      const open = json.hidden;
      json.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
    });
    const detail = el('div', 'tool-detail');
    card.append(head, detail, json);
    log.append(card);
    toolCards.set(itemId, { card, status, detail, json });
    scrollToEnd();
    return card;
  }

  function announce(text: string): void {
    appendMessage('system', text);
  }

  function openStream(): void {
    if (streamBubble) return;
    autoScroll = true;
    streamBubble = appendMessage('assistant');
  }

  function findPlanItem(itemId: string): PlanItem | undefined {
    return plan?.items.find((item) => item.id === itemId);
  }

  function updatePlanProgress(): void {
    if (!plan || !planUi) return;
    const total = planUi.total || 1;
    const doneCount = plan.items.filter((i) => i.status === 'done').length;
    const failedCount = plan.items.filter((i) => i.status === 'failed').length;
    const pct = Math.round((doneCount / total) * 100);
    planUi.bar.style.width = `${pct}%`;
    planUi.bar.classList.toggle('done', doneCount === total && failedCount === 0);
    planUi.bar.classList.toggle('failed', failedCount > 0);
    if (failedCount > 0) planUi.state.textContent = `ошибка (${doneCount}/${total})`;
    else if (doneCount === total) planUi.state.textContent = `готово (${doneCount}/${total})`;
    else if (plan.autoRun) planUi.state.textContent = `выполняю ${doneCount}/${total}…`;
  }

  function renderPlan(next: Plan): void {
    removeWelcome();
    setThinking(null);
    plan = next;
    streamBubble = null;
    const card = el('section', 'card plan', { 'aria-label': 'План изменений' });
    const head = el('div', 'plan-head');
    const title = el('h3');
    title.textContent = `План · ${next.items.length} шаг.`;
    const seed = el('span', 'seed');
    seed.textContent = next.styleId ? `${next.styleId} · #${next.seed}` : `#${next.seed}`;
    head.append(title, seed);

    const progress = el('div', 'plan-progress');
    const bar = el('div', 'plan-progress-bar');
    progress.append(bar);

    const list = el('ol', 'plan-items');
    const boxes: HTMLInputElement[] = [];
    const itemRows = new Map<string, { li: HTMLElement; icon: HTMLElement }>();
    const editors: Array<{
      item: PlanItem;
      area: HTMLTextAreaElement;
      error: HTMLElement;
      timer: number;
      baseline: string;
    }> = [];

    const hasDestructive = next.items.some((item) => item.destructive);
    const isAuto = Boolean(next.autoRun && !hasDestructive && next.items.length > 0);

    next.items.forEach((item, index) => {
      const li = el('li', 'plan-item', { 'data-status': item.status });
      const box = el('input', '', { type: 'checkbox', 'aria-label': `Включить шаг ${index + 1}: ${item.title}` });
      box.checked = true;
      box.disabled = isAuto;
      box.dataset.itemId = item.id;
      boxes.push(box);

      const icon = el('span', 'step-icon');
      icon.textContent = item.status === 'done' ? '✓' : item.status === 'failed' ? '✕' : '○';
      itemRows.set(item.id, { li, icon });

      const body = el('div');
      const itemTitle = el('div', 'title');
      itemTitle.textContent = item.title;
      const meta = el('div', 'meta');
      const tool = el('span');
      tool.textContent = item.tool;
      meta.append(tool);
      if (item.destructive) {
        const danger = el('span', 'danger');
        danger.textContent = 'деструктивно';
        meta.append(danger);
      }
      body.append(itemTitle, meta);

      const area = el('textarea', '', { rows: '3', 'aria-label': `Аргументы шага ${index + 1}`, spellcheck: 'false' });
      area.hidden = true;
      area.value = JSON.stringify(item.args, null, 2);
      const error = el('div', 'json-error');
      error.setAttribute('role', 'alert');
      const editor = { item, area, error, timer: 0, baseline: area.value };
      editors.push(editor);
      area.addEventListener('input', () => {
        window.clearTimeout(editor.timer);
        editor.timer = window.setTimeout(() => void submitItemEdit(editor), 500);
      });
      body.append(area, error);
      li.append(box, icon, body);
      list.append(li);
    });

    const actions = el('div', 'plan-actions');
    const edit = el('button', 'card-btn', { type: 'button', 'aria-pressed': 'false' });
    edit.textContent = 'Правка';
    const approve = el('button', 'card-btn primary', { type: 'button' });
    approve.textContent = hasDestructive ? 'Подтвердить' : 'Approve';
    const reject = el('button', 'card-btn', { type: 'button' });
    reject.textContent = 'Отклонить';
    const state = el('span', 'plan-state');

    if (isAuto) {
      state.textContent = 'автовыполнение…';
      actions.append(state);
    } else {
      actions.append(edit, approve, reject, state);
    }

    card.append(head, progress, list, actions);
    log.append(card);
    planUi = { card, bar, state, itemRows, total: next.items.length };
    updatePlanProgress();
    scrollToEnd();

    edit.addEventListener('click', () => {
      const editing = edit.getAttribute('aria-pressed') !== 'true';
      edit.setAttribute('aria-pressed', String(editing));
      edit.textContent = editing ? 'Готово' : 'Правка';
      for (const editor of editors) {
        editor.area.hidden = !editing;
        if (!editing) {
          window.clearTimeout(editor.timer);
          void submitItemEdit(editor);
        }
      }
    });

    approve.addEventListener('click', () => {
      const ids = boxes.filter((box) => box.checked).map((box) => box.dataset.itemId ?? '').filter(Boolean);
      if (!ids.length) {
        state.textContent = 'выбери хотя бы один шаг';
        return;
      }
      edit.setAttribute('disabled', 'true');
      approve.setAttribute('disabled', 'true');
      reject.setAttribute('disabled', 'true');
      state.textContent = 'выполняется…';
      void api<unknown>(`/plans/${encodeURIComponent(next.id)}/approve`, {
        method: 'POST',
        body: JSON.stringify({ items: ids, destructive: hasDestructive }),
      }).then((res) => {
        if (!res.ok) {
          state.textContent = res.status === 401 ? 'токен отклонён' : `ошибка ${res.status}`;
          approve.removeAttribute('disabled');
          reject.removeAttribute('disabled');
          edit.removeAttribute('disabled');
        }
      });
    });

    reject.addEventListener('click', () => {
      edit.setAttribute('disabled', 'true');
      approve.setAttribute('disabled', 'true');
      reject.setAttribute('disabled', 'true');
      state.textContent = 'отклонён';
      void api<unknown>(`/plans/${encodeURIComponent(next.id)}/reject`, { method: 'POST' }).then((res) => {
        if (!res.ok) {
          state.textContent = res.status === 401 ? 'токен отклонён' : `ошибка ${res.status}`;
          approve.removeAttribute('disabled');
          reject.removeAttribute('disabled');
          edit.removeAttribute('disabled');
        }
      });
    });
  }

  async function submitItemEdit(
    editor: { item: PlanItem; area: HTMLTextAreaElement; error: HTMLElement; baseline: string },
  ): Promise<void> {
    if (editor.area.value === editor.baseline) return;
    const value = editor.area.value;
    const parsed = parseArgsJson(value);
    if (!parsed.ok) {
      editor.area.classList.add('invalid');
      editor.error.textContent = parsed.error;
      return;
    }
    editor.area.classList.remove('invalid');
    editor.error.textContent = '';
    const id = plan?.id;
    if (!id) return;
    const res = await api<unknown>(`/plans/${encodeURIComponent(id)}/items/${encodeURIComponent(editor.item.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ args: parsed.value }),
    });
    if (res.ok) {
      editor.item.args = parsed.value;
      editor.baseline = value;
    } else {
      editor.error.textContent = res.status === 401 ? 'токен отклонён (401)' : `не сохранено: ${res.status}`;
    }
  }

  function setToolStatus(itemId: string, status: 'running' | 'done' | 'failed', text?: string): void {
    const item = findPlanItem(itemId);
    const name = item?.tool ?? itemId;
    const entry = toolCards.get(itemId);
    if (!entry) appendToolCard(itemId, name, item?.args ?? {});
    const current = toolCards.get(itemId);
    if (current) {
      current.card.dataset.status = status;
      current.status.textContent = status === 'running' ? 'выполняется' : status === 'done' ? 'готово' : 'ошибка';
      current.detail.textContent = text ? text.split(/\r?\n/).slice(0, 4).join('\n') : '';
    }
    if (item) item.status = status === 'failed' ? 'failed' : status === 'done' ? 'done' : 'pending';
    const row = planUi?.itemRows.get(itemId);
    if (row) {
      row.li.dataset.status = status;
      row.icon.textContent = status === 'done' ? '✓' : status === 'failed' ? '✕' : '◌';
    }
    updatePlanProgress();
    scrollToEnd();
  }

  function handleEvent(raw: string): void {
    let event: ChatEvent;
    try {
      event = JSON.parse(raw) as ChatEvent;
    } catch {
      return;
    }
    switch (event.type) {
      case 'thinking':
        if (typeof event.text === 'string') setThinking(event.text);
        break;
      case 'message':
        setThinking(null);
        streamBubble = null;
        if (typeof event.text === 'string' && event.text.trim()) {
          appendMessage('assistant', event.text);
        }
        break;
      case 'token':
        if (typeof event.text !== 'string') return;
        setThinking(null);
        openStream();
        if (streamBubble) streamBubble.textContent += event.text;
        scrollToEnd();
        break;
      case 'plan':
        if (event.plan && Array.isArray(event.plan.items)) renderPlan(event.plan);
        break;
      case 'progress': {
        const total = Math.max(1, Number(event.total) || 1);
        const step = Math.max(0, Math.min(total, Number(event.step) || 0));
        const pct = Math.round((step / total) * 100);
        progressWrap.hidden = false;
        progressLabel.textContent = event.label || 'Выполняю…';
        progressPct.textContent = `${pct}%`;
        progressFill.style.width = `${pct}%`;
        break;
      }
      case 'tool':
        streamBubble = null;
        if (typeof event.itemId === 'string') setToolStatus(event.itemId, event.status, event.text);
        break;
      case 'notice':
        streamBubble = null;
        announce(event.text);
        break;
      case 'error':
        setThinking(null);
        progressWrap.hidden = true;
        streamBubble = null;
        appendMessage('error', event.text);
        if (event.code === 'auth') {
          authFailed = true;
          setBanner('auth', 'Токен отклонён. Перезапусти лаунчер, чтобы обновить его.', 'bad');
          updatePill();
        }
        break;
      case 'done':
        setThinking(null);
        progressWrap.hidden = true;
        streamBubble = null;
        void pollHealth();
        void refreshChatsListOnly();
        break;
      default:
        break;
    }
  }

  function connectSse(): void {
    if (!cfg || authFailed || es) return;
    const url = `${base()}/events?token=${encodeURIComponent(cfg.token)}`;
    let source: EventSource;
    try {
      source = new EventSource(url);
    } catch {
      scheduleReconnect();
      return;
    }
    es = source;
    source.onopen = () => clearBanner('sse');
    source.onmessage = (message) => {
      if (typeof message.data === 'string') handleEvent(message.data);
    };
    source.onerror = () => {
      source.close();
      if (es === source) es = null;
      if (authFailed) return;
      setBanner('sse', 'Связь с агентом потеряна — переподключаюсь через 2 с…', 'warn');
      scheduleReconnect();
    };
  }

  function scheduleReconnect(): void {
    if (reconnectTimer !== null) return;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connectSse();
    }, 2000);
  }

  function closeSse(): void {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (es) {
      es.close();
      es = null;
    }
  }

  interface ApiResponse<T> {
    ok: boolean;
    status: number;
    body: T | null;
  }

  async function api<T>(path: string, init: RequestInit = {}): Promise<ApiResponse<T>> {
    if (!cfg) return { ok: false, status: 0, body: null };
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 30_000);
    let res: Response;
    try {
      res = await fetch(`${base()}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-FLAI-Token': cfg.token,
          ...(init.headers ?? {}),
        },
      });
    } catch {
      return { ok: false, status: 0, body: null };
    } finally {
      window.clearTimeout(timer);
    }
    let body: T | null = null;
    try {
      body = (await res.json()) as T;
    } catch {
      body = null;
    }
    if (res.status === 401 && !authFailed) {
      authFailed = true;
      closeSse();
      setBanner('auth', 'Токен отклонён (401). Перезапусти лаунчер, чтобы обновить его.', 'bad');
      updatePill();
    }
    return { ok: res.ok, status: res.status, body };
  }

  async function pollHealth(): Promise<void> {
    if (!cfg) return;
    const res = await api<{ ok?: boolean; version?: string; bridge?: BridgeStatus }>('/health');
    if (res.status === 401) return;
    if (!res.ok) {
      setBanner('agent', 'Агент не отвечает. Проверь, запущен ли лаунчер и агент.', 'bad');
      if (bridge?.state !== 'down') bridge = { state: 'down' };
      updatePill();
      return;
    }
    clearBanner('agent');
    const wasAuth = authFailed;
    authFailed = false;
    if (wasAuth) {
      clearBanner('auth');
      connectSse();
    }
    bridge = res.body?.bridge ?? readBridgeStatus();
    updatePill();
    if (!es && !wasAuth) connectSse();
    if (!chatsHydrated) void loadChats();
  }

  function readBridgeStatus(): BridgeStatus | null {
    try {
      return window.__flai?.status?.() ?? null;
    } catch {
      return null;
    }
  }

  function updateCount(): void {
    count.textContent = `${input.value.length}/${MAX_INPUT_CHARS}`;
  }

  function hideSlash(): void {
    slashItems = [];
    slash.hidden = true;
    slash.replaceChildren();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }

  function pickSlash(command: SlashCommand): void {
    input.value = applyCommand(command);
    hideSlash();
    updateCount();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  function renderSlash(): void {
    slash.replaceChildren();
    if (!slashItems.length) {
      hideSlash();
      return;
    }
    slash.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    slashItems.forEach((command, index) => {
      const item = el('button', 'slash-item', {
        type: 'button',
        role: 'option',
        id: `flai-slash-${index}`,
        'aria-selected': String(index === slashIndex),
      });
      const cmd = el('span', 'cmd');
      cmd.textContent = `/${command.name}`;
      const hint = el('span', 'hint');
      hint.textContent = command.hint;
      item.append(cmd, hint);
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        pickSlash(command);
      });
      slash.append(item);
    });
    input.setAttribute('aria-activedescendant', `flai-slash-${slashIndex}`);
  }

  function updateSlash(): void {
    slashItems = filterSlash(input.value);
    slashIndex = 0;
    if (slashItems.length) renderSlash();
    else hideSlash();
  }

  function moveSlash(delta: number): void {
    if (!slashItems.length) return;
    slashIndex = (slashIndex + delta + slashItems.length) % slashItems.length;
    for (const [index, node] of Array.from(slash.children).entries()) {
      node.setAttribute('aria-selected', String(index === slashIndex));
    }
    const active = slash.children[slashIndex];
    if (active instanceof HTMLElement) active.scrollIntoView({ block: 'nearest' });
    input.setAttribute('aria-activedescendant', `flai-slash-${slashIndex}`);
  }

  async function runDirectCommand(name: string, args?: string): Promise<void> {
    const res = await api<{ ok?: boolean; result?: unknown; style?: string; key?: string; seed?: number; error?: { message?: string } }>(
      '/command',
      {
        method: 'POST',
        body: JSON.stringify(args ? { name, args } : { name }),
      },
    );
    if (!res.ok) {
      const errMsg = res.body?.error?.message ?? (res.status === 401 ? 'Токен отклонён (401).' : `Команда /${name} не выполнена (${res.status || 'сеть'}).`);
      appendMessage('error', errMsg);
      return;
    }
    const text = typeof res.body?.result === 'string'
      ? res.body.result
      : res.body?.style !== undefined
        ? `Стиль: ${res.body.style || 'сброшен'}`
        : res.body?.key !== undefined
          ? `Тональность: ${res.body.key || 'сброшена'}`
          : res.body?.seed !== undefined
            ? `Seed: ${res.body.seed}`
            : `/${name}: выполнено.`;
    appendMessage('assistant', text);
    void pollHealth();
  }

  function renderAttachStrip(): void {
    attachStrip.replaceChildren();
    attachStrip.hidden = pendingAttachments.length === 0;
    for (const att of pendingAttachments) {
      const chip = el('div', 'attach-chip', { title: att.summary ?? att.name });
      if (att.kind === 'image') {
        const thumb = el('img', 'attach-thumb', { src: uploadUrlFor(att.id), alt: att.name });
        chip.append(thumb);
      } else {
        const ico = el('span');
        ico.textContent = att.kind === 'audio' ? '🎵' : att.kind === 'midi' ? '🎹' : '📄';
        chip.append(ico);
      }
      const nameEl = el('span', 'attach-name');
      nameEl.textContent = att.name;
      const del = el('button', 'attach-del', { type: 'button', 'aria-label': `Убрать ${att.name}` });
      del.textContent = '✕';
      del.addEventListener('click', () => {
        pendingAttachments = pendingAttachments.filter((a) => a.id !== att.id);
        renderAttachStrip();
      });
      chip.append(nameEl, del);
      attachStrip.append(chip);
    }
  }

  async function uploadOneFile(file: File): Promise<void> {
    if (!cfg) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 60_000);
    try {
      const res = await fetch(`${base()}/uploads`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'X-FLAI-Token': cfg.token,
          'X-File-Name': encodeURIComponent(file.name || `paste_${Date.now()}.png`),
          'Content-Type': file.type || 'application/octet-stream',
        },
        body: file,
      });
      const parsed = (await res.json().catch(() => null)) as {
        ok?: boolean;
        file?: UploadAttachmentUi;
        error?: { message?: string };
      } | null;
      if (!res.ok || !parsed?.ok || !parsed.file) {
        appendMessage('error', parsed?.error?.message ?? `Не удалось загрузить «${file.name}» (${res.status}).`);
        return;
      }
      pendingAttachments.push({
        id: parsed.file.id,
        name: parsed.file.name,
        kind: parsed.file.kind,
        ...(parsed.file.summary ? { summary: parsed.file.summary } : {}),
      });
      renderAttachStrip();
    } catch {
      appendMessage('error', `Ошибка загрузки файла «${file.name}».`);
    } finally {
      window.clearTimeout(timer);
    }
  }

  async function handleUploadFiles(files: FileList | File[]): Promise<void> {
    const list = Array.from(files).slice(0, 6);
    if (list.length === 0) return;
    attachBtn.disabled = true;
    try {
      for (const file of list) {
        if (pendingAttachments.length >= 6) break;
        await uploadOneFile(file);
      }
    } finally {
      attachBtn.disabled = false;
      input.focus();
    }
  }

  async function sendMessage(): Promise<void> {
    if (!cfg || sending) return;
    const rawText = clampText(input.value).trim();
    const attsToSend = [...pendingAttachments];
    if (!rawText && attsToSend.length === 0) return;
    const text = rawText || 'Проанализируй прикреплённые файлы и помоги с проектом';
    input.value = '';
    pendingAttachments = [];
    renderAttachStrip();
    updateCount();
    hideSlash();
    autoScroll = true;
    appendMessage('user', text, attsToSend);
    sending = true;
    sendBtn.disabled = true;
    try {
      if (/^\/undo\b/i.test(text)) {
        const to = text.replace(/^\/undo\b/i, '').trim();
        const res = await api<unknown>('/undo', {
          method: 'POST',
          body: JSON.stringify(to ? { to } : {}),
        });
        if (!res.ok) {
          appendMessage('error', res.status === 401 ? 'Токен отклонён (401).' : `Откат не запущен: ${res.status || 'сеть'}.`);
        } else {
          announce('Откат выполнен.');
          void pollHealth();
        }
      } else {
        const cmdMatch = /^\/(bpm|style|key|ref|snap|ab|seed|play|stop|render|plugins)(?:\s+([\s\S]*))?$/i.exec(text);
        if (cmdMatch && attsToSend.length === 0) {
          await runDirectCommand(cmdMatch[1]!.toLowerCase(), cmdMatch[2]?.trim());
        } else {
          setThinking('Отправляю запрос…');
          const res = await api<{ planId?: string; chatId?: string }>('/chat', {
            method: 'POST',
            body: JSON.stringify({
              text,
              ...(activeChatId ? { chatId: activeChatId } : {}),
              ...(attsToSend.length > 0 ? { attachments: attsToSend.map((a) => a.id) } : {}),
            }),
          });
          if (!res.ok) {
            setThinking(null);
            appendMessage('error', res.status === 401 ? 'Токен отклонён (401).' : `Сообщение не отправлено: ${res.status || 'сеть'}.`);
          } else {
            if (res.body?.chatId) activeChatId = res.body.chatId;
            if (chatTitleEl.textContent === 'Новый чат') {
              const titleSeed = rawText || attsToSend[0]?.name || 'Новый чат';
              chatTitleEl.textContent = titleSeed.length <= 44 ? titleSeed : `${titleSeed.slice(0, 43)}…`;
            }
          }
        }
      }
    } finally {
      sending = false;
      sendBtn.disabled = false;
      input.focus();
    }
  }

  function renderPluginsList(): void {
    pList.replaceChildren();
    const query = pSearch.value.trim().toLowerCase();
    const filtered = inventoryEntries.filter((item) => {
      if (pluginFilter === 'custom' && !item.isCustom) return false;
      if (pluginFilter === 'generator' && item.kind !== 'generator') return false;
      if (pluginFilter === 'effect' && item.kind !== 'effect') return false;
      if (query && !item.name.toLowerCase().includes(query) && !item.category.toLowerCase().includes(query)) return false;
      return true;
    });
    const customCount = inventoryEntries.filter((i) => i.isCustom).length;
    pSummary.textContent = `${inventoryEntries.length} шт. (${customCount} VST)`;
    if (filtered.length === 0) {
      const empty = el('div', 'msg system');
      empty.textContent = inventoryEntries.length === 0 ? 'Загрузка списка плагинов…' : 'По фильтру ничего не найдено.';
      pList.append(empty);
      return;
    }
    for (const item of filtered.slice(0, 150)) {
      const row = el('div', 'plugin-row');
      const info = el('div', 'plugin-info');
      const name = el('div', 'plugin-name');
      name.textContent = item.name;
      const meta = el('div', 'plugin-meta');
      meta.textContent = `${item.kind === 'generator' ? 'Инструмент' : 'Эффект'} · ${item.category}`;
      info.append(name, meta);

      const badge = el('span', `plugin-badge ${item.isCustom ? 'custom' : ''}`);
      badge.textContent = item.format ?? (item.isCustom ? 'VST' : 'FL');

      const addBtn = el('button', 'plugin-add', { type: 'button', title: 'Подключить через агента' });
      addBtn.textContent = '+ Добавить';
      addBtn.addEventListener('click', () => {
        closePlugins();
        input.value =
          item.kind === 'generator'
            ? `Добавь инструмент ${item.name}`
            : `Подключи эффект ${item.name} на Master`;
        updateCount();
        void sendMessage();
      });

      row.append(info, badge, addBtn);
      pList.append(row);
    }
  }

  async function loadInventory(refresh = false): Promise<void> {
    pSummary.textContent = refresh ? 'сканирование…' : 'загрузка…';
    const res = await api<{
      generators?: Array<Omit<InventoryEntry, 'kind'>>;
      effects?: Array<Omit<InventoryEntry, 'kind'>>;
    }>(refresh ? '/inventory/refresh' : '/inventory', refresh ? { method: 'POST' } : {});
    if (!res.ok || !res.body) {
      pSummary.textContent = 'ошибка загрузки';
      return;
    }
    const gens = (res.body.generators ?? []).map((g) => ({ ...g, kind: 'generator' as const }));
    const fxs = (res.body.effects ?? []).map((f) => ({ ...f, kind: 'effect' as const }));
    inventoryEntries = [...gens, ...fxs];
    renderPluginsList();
    void pollHealth();
  }

  function openPlugins(): void {
    pluginsBackdrop.classList.add('open');
    pluginsBackdrop.hidden = false;
    void loadInventory(false);
    pSearch.focus();
  }

  function closePlugins(): void {
    pluginsBackdrop.classList.remove('open');
    pluginsBackdrop.hidden = true;
  }

  log.addEventListener('scroll', () => {
    autoScroll = isNearBottom({ scrollTop: log.scrollTop, clientHeight: log.clientHeight, scrollHeight: log.scrollHeight });
  });

  input.addEventListener('input', () => {
    updateCount();
    updateSlash();
  });

  input.addEventListener('keydown', (keyEvent) => {
    if (keyEvent.isComposing) return;
    if (keyEvent.key === 'Escape' && slashItems.length) {
      keyEvent.preventDefault();
      hideSlash();
      return;
    }
    if (slashItems.length && keyEvent.key === 'ArrowDown') {
      keyEvent.preventDefault();
      moveSlash(1);
      return;
    }
    if (slashItems.length && keyEvent.key === 'ArrowUp') {
      keyEvent.preventDefault();
      moveSlash(-1);
      return;
    }
    if (slashItems.length && keyEvent.key === 'Tab') {
      keyEvent.preventDefault();
      const command = slashItems[slashIndex];
      if (command) pickSlash(command);
      return;
    }
    if (keyEvent.key === 'Enter' && !keyEvent.shiftKey) {
      keyEvent.preventDefault();
      if (slashItems.length) {
        const command = slashItems[slashIndex];
        if (command) pickSlash(command);
        return;
      }
      void sendMessage();
    }
  });

  sendBtn.addEventListener('click', () => void sendMessage());
  playBtn.addEventListener('click', () => void runDirectCommand('play'));
  stopBtn.addEventListener('click', () => void runDirectCommand('stop'));
  undoBtn.addEventListener('click', () => {
    void api<unknown>('/undo', { method: 'POST', body: '{}' }).then((res) => {
      if (res.ok) {
        announce('Последнее действие отменено.');
        void pollHealth();
      } else {
        appendMessage('error', `Не удалось откатить (${res.status || 'сеть'}).`);
      }
    });
  });

  pluginsBtn.addEventListener('click', openPlugins);
  tVst.addEventListener('click', openPlugins);
  pClose.addEventListener('click', closePlugins);
  pRefresh.addEventListener('click', () => void loadInventory(true));
  pSearch.addEventListener('input', renderPluginsList);
  pluginsBackdrop.addEventListener('click', (e) => { if (e.target === pluginsBackdrop) closePlugins(); });
  for (const tab of Array.from(pluginsBackdrop.querySelectorAll<HTMLButtonElement>('.tab-btn'))) {
    tab.addEventListener('click', () => {
      pluginFilter = (tab.dataset.filter as typeof pluginFilter) || 'all';
      for (const other of Array.from(pluginsBackdrop.querySelectorAll<HTMLButtonElement>('.tab-btn'))) {
        other.setAttribute('aria-pressed', String(other === tab));
      }
      renderPluginsList();
    });
  }

  updateCount();
  showWelcome();

  function expand(): void {
    host.removeAttribute('data-collapsed');
    panel.classList.remove('collapsed');
    collapseBtn.textContent = '−';
    collapseBtn.setAttribute('aria-label', 'Свернуть панель');
    collapseBtn.title = 'Свернуть';
  }

  function collapse(): void {
    host.setAttribute('data-collapsed', '');
    panel.classList.add('collapsed');
    collapseBtn.textContent = '+';
    collapseBtn.setAttribute('aria-label', 'Развернуть панель');
    collapseBtn.title = 'Развернуть';
  }

  let currentAuthMode: 'api_key' | 'codex' = 'api_key';
  let currentTempMode: 'auto' | 'manual' = 'auto';
  type ReasoningLevel = 'auto' | 'low' | 'medium' | 'high' | 'max';
  let currentReasoningEffort: ReasoningLevel = 'auto';
  let codexPollTimer: number | null = null;

  const REASONING_HINTS: Record<ReasoningLevel, string> = {
    auto: 'Авто: уровень размышления по умолчанию модели',
    low: 'Low: быстрые ответы и простые команды',
    medium: 'Med: баланс скорости и качества бита/сведения',
    high: 'High: глубокое продумывание сложных аранжировок',
    max: 'Max: максимум размышления (для o-серии / GPT-5 / Codex)',
  };

  function applyAuthModeUi(mode: 'api_key' | 'codex'): void {
    currentAuthMode = mode;
    authCodexTab.setAttribute('aria-pressed', String(mode === 'codex'));
    authKeyTab.setAttribute('aria-pressed', String(mode === 'api_key'));
    codexBox.hidden = mode !== 'codex';
    apiKeyBox.hidden = mode === 'codex';
  }

  function applyTempModeUi(mode: 'auto' | 'manual'): void {
    currentTempMode = mode;
    tempAutoTab.setAttribute('aria-pressed', String(mode === 'auto'));
    tempManualTab.setAttribute('aria-pressed', String(mode === 'manual'));
    tempAutoHint.hidden = mode !== 'auto';
    sTemperature.hidden = mode !== 'manual';
  }

  function applyReasoningUi(level: ReasoningLevel): void {
    currentReasoningEffort = level;
    for (const btn of Array.from(reasoningSeg.querySelectorAll<HTMLButtonElement>('button[data-reasoning]'))) {
      btn.setAttribute('aria-pressed', String(btn.dataset.reasoning === level));
    }
    reasoningHint.textContent = REASONING_HINTS[level];
  }

  async function refreshCodexStatus(): Promise<boolean> {
    const res = await api<{ connected?: boolean; source?: string; email?: string }>('/auth/codex/status');
    if (!res.ok || !res.body) {
      codexDot.className = 'dot bad';
      codexLabel.textContent = 'Не удалось проверить статус Codex';
      return false;
    }
    if (res.body.connected) {
      codexDot.className = 'dot ok';
      const who = res.body.email ? res.body.email : 'подключено';
      const src = res.body.source === 'codex_cli' ? 'из ~/.codex' : 'OAuth';
      codexLabel.textContent = `Подключён (${who}, ${src})`;
      return true;
    }
    codexDot.className = 'dot bad';
    codexLabel.textContent = 'Не подключён';
    return false;
  }

  function stopCodexPoll(): void {
    if (codexPollTimer !== null) {
      window.clearInterval(codexPollTimer);
      codexPollTimer = null;
    }
  }

  function openSettings(): void {
    settingsBackdrop.classList.add('open');
    settingsBackdrop.hidden = false;
    void loadSettings();
  }
  function closeSettings(): void {
    stopCodexPoll();
    settingsBackdrop.classList.remove('open');
    settingsBackdrop.hidden = true;
  }
  async function loadSettings(): Promise<void> {
    sStatus.textContent = 'загрузка…';
    const res = await api<{ settings?: { authMode?: 'api_key' | 'codex'; baseUrl: string; apiKey: string; apiKeySet: boolean; model: string; temperature: number; temperatureMode?: 'auto' | 'manual'; reasoningEffort?: ReasoningLevel; sampleDirs?: string[] } }>('/settings');
    if (!res.ok || !res.body?.settings) { sStatus.textContent = 'не удалось загрузить настройки'; return; }
    const s = res.body.settings;
    sBaseUrl.value = s.baseUrl ?? '';
    sApiKey.value = '';
    sApiKey.placeholder = s.apiKeySet ? s.apiKey : 'sk-… (оставь пустым, чтобы не менять)';
    sModel.value = s.model ?? '';
    sTemperature.value = String(s.temperature ?? 0.7);
    applyTempModeUi(s.temperatureMode === 'manual' ? 'manual' : 'auto');
    const r = s.reasoningEffort;
    applyReasoningUi(r === 'low' || r === 'medium' || r === 'high' || r === 'max' ? r : 'auto');
    sSampleDirs.value = Array.isArray(s.sampleDirs) ? s.sampleDirs.join('\n') : '';
    applyAuthModeUi(s.authMode === 'codex' ? 'codex' : 'api_key');
    const codexConnected = await refreshCodexStatus();
    if (currentAuthMode === 'codex' && codexConnected) {
      await scanModels(true);
    } else {
      sStatus.textContent = '';
    }
  }
  async function saveSettings(): Promise<void> {
    sStatus.textContent = 'сохранение…';
    const rawTemp = Number(sTemperature.value);
    const sampleDirs = sSampleDirs.value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const payload: Record<string, unknown> = {
      authMode: currentAuthMode,
      baseUrl: sBaseUrl.value.trim(),
      model: sModel.value.trim(),
      temperatureMode: currentTempMode,
      reasoningEffort: currentReasoningEffort,
      sampleDirs,
      ...(Number.isFinite(rawTemp) ? { temperature: rawTemp } : {}),
    };
    if (sApiKey.value.trim()) payload.apiKey = sApiKey.value.trim();
    const res = await api<{ settings?: { apiKey: string; apiKeySet: boolean } }>('/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    if (!res.ok || !res.body?.settings) { sStatus.textContent = 'ошибка сохранения'; return; }
    sApiKey.value = '';
    sApiKey.placeholder = res.body.settings.apiKeySet ? res.body.settings.apiKey : 'sk-… (оставь пустым, чтобы не менять)';
    sStatus.textContent = 'сохранено';
  }
  async function scanModels(autoPickForCodex = false): Promise<void> {
    sStatus.textContent = 'сканирование моделей…';
    const payload: Record<string, unknown> = { authMode: currentAuthMode };
    if (sBaseUrl.value.trim()) payload.baseUrl = sBaseUrl.value.trim();
    if (sApiKey.value.trim()) payload.apiKey = sApiKey.value.trim();
    const res = await api<{ models?: string[]; error?: { message?: string } }>('/settings/models', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!res.ok || !res.body?.models) {
      sStatus.textContent = res.body?.error?.message ?? (res.body ? 'ошибка сканирования' : 'сеть недоступна');
      return;
    }
    const models = res.body.models;
    sModels.innerHTML = models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
    sModelSelect.innerHTML = models.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('');
    sModelSelect.hidden = models.length === 0;
    if ((autoPickForCodex || currentAuthMode === 'codex') && models.length > 0 && !models.includes(sModel.value.trim())) {
      sModel.value = models[0]!;
    }
    if (models.includes(sModel.value.trim())) {
      sModelSelect.value = sModel.value.trim();
    }
    sStatus.textContent = `найдено ${models.length} моделей`;
  }

  sModelSelect.addEventListener('change', () => {
    if (sModelSelect.value) sModel.value = sModelSelect.value;
  });
  sModel.addEventListener('input', () => {
    const val = sModel.value.trim();
    if (Array.from(sModelSelect.options).some((opt) => opt.value === val)) {
      sModelSelect.value = val;
    }
  });

  authCodexTab.addEventListener('click', () => {
    applyAuthModeUi('codex');
    void refreshCodexStatus().then((connected) => {
      if (connected) void scanModels(true);
    });
  });
  authKeyTab.addEventListener('click', () => {
    applyAuthModeUi('api_key');
    sModelSelect.hidden = true;
    sStatus.textContent = '';
  });
  tempAutoTab.addEventListener('click', () => applyTempModeUi('auto'));
  tempManualTab.addEventListener('click', () => {
    applyTempModeUi('manual');
    sTemperature.focus();
  });
  for (const btn of Array.from(reasoningSeg.querySelectorAll<HTMLButtonElement>('button[data-reasoning]'))) {
    btn.addEventListener('click', () => {
      const level = btn.dataset.reasoning;
      if (level === 'auto' || level === 'low' || level === 'medium' || level === 'high' || level === 'max') {
        applyReasoningUi(level);
      }
    });
  }
  codexLoginBtn.addEventListener('click', () => {
    sStatus.textContent = 'Открываю вход OpenAI в браузере…';
    void api<{ ok?: boolean; error?: { message?: string } }>('/auth/codex/start', {
      method: 'POST',
      body: '{}',
    }).then((res) => {
      if (!res.ok) {
        sStatus.textContent = res.body?.error?.message ?? 'Не удалось запустить вход Codex';
        return;
      }
      sStatus.textContent = 'Заверши вход в открывшемся окне браузера…';
      stopCodexPoll();
      let tries = 0;
      codexPollTimer = window.setInterval(() => {
        tries += 1;
        void refreshCodexStatus().then((connected) => {
          if (connected || tries > 60) {
            stopCodexPoll();
            if (connected) {
              sStatus.textContent = 'Codex подключён!';
              void scanModels(true);
            }
          }
        });
      }, 2000);
    });
  });
  codexImportBtn.addEventListener('click', () => {
    sStatus.textContent = 'Импортирую из ~/.codex/auth.json…';
    void api<{ ok?: boolean; models?: string[]; model?: string; error?: { message?: string } }>('/auth/codex/start', {
      method: 'POST',
      body: JSON.stringify({ importExisting: true }),
    }).then((res) => {
      if (!res.ok) {
        sStatus.textContent = res.body?.error?.message ?? 'Файл ~/.codex/auth.json не найден';
        return;
      }
      if (res.body?.model) sModel.value = res.body.model;
      void refreshCodexStatus();
      void scanModels(true);
    });
  });
  codexLogoutBtn.addEventListener('click', () => {
    void api('/auth/codex/logout', { method: 'POST', body: '{}' }).then(() => {
      void refreshCodexStatus();
      sStatus.textContent = 'Сессия Codex отключена';
    });
  });

  async function loadSkills(): Promise<void> {
    skSummary.textContent = 'загрузка…';
    const res = await api<{ skills?: SkillEntry[] }>('/skills');
    if (!res.ok || !res.body?.skills) {
      skSummary.textContent = 'ошибка';
      return;
    }
    const list = res.body.skills;
    skSummary.textContent = `${list.length} шт.`;
    skList.replaceChildren();
    for (const sk of list) {
      const row = el('div', 'plugin-row');
      const info = el('div', 'plugin-info');
      const name = el('div', 'plugin-name');
      name.textContent = sk.name;
      const meta = el('div', 'plugin-meta');
      meta.textContent = sk.description;
      info.append(name, meta);
      const badge = el('span', `plugin-badge ${sk.source === 'user' ? 'custom' : ''}`);
      badge.textContent = sk.source === 'user' ? 'свой' : 'база';
      const useBtn = el('button', 'plugin-add', { type: 'button' });
      useBtn.textContent = 'Применить';
      useBtn.addEventListener('click', () => {
        closeSkills();
        input.value = `Прочитай скилл ${sk.name} и примени его к текущему проекту`;
        updateCount();
        void sendMessage();
      });
      row.append(info, badge, useBtn);
      if (sk.source === 'user') {
        const delBtn = el('button', 'plugin-del', { type: 'button', title: 'Удалить скилл' });
        delBtn.textContent = '✕';
        delBtn.addEventListener('click', () => {
          void api(`/skills/${encodeURIComponent(sk.name)}`, { method: 'DELETE' }).then(() => void loadSkills());
        });
        row.append(delBtn);
      }
      skList.append(row);
    }
  }
  function openSkills(): void {
    skillsBackdrop.classList.add('open');
    skillsBackdrop.hidden = false;
    skStatus.textContent = '';
    void loadSkills();
  }
  function closeSkills(): void {
    skillsBackdrop.classList.remove('open');
    skillsBackdrop.hidden = true;
  }

  skillsBtn.addEventListener('click', openSkills);
  skClose.addEventListener('click', closeSkills);
  skillsBackdrop.addEventListener('click', (e) => { if (e.target === skillsBackdrop) closeSkills(); });
  skInstall.addEventListener('click', () => {
    const name = skName.value.trim();
    const url = skUrl.value.trim();
    const content = skContent.value.trim();
    if (!name) { skStatus.textContent = 'Укажи имя скилла'; return; }
    if (!url && !content) { skStatus.textContent = 'Укажи HTTPS-ссылку или текст инструкции'; return; }
    skStatus.textContent = 'устанавливаю…';
    void api<{ ok?: boolean; error?: { message?: string } }>('/skills/install', {
      method: 'POST',
      body: JSON.stringify({ name, ...(url ? { url } : {}), ...(content ? { content } : {}) }),
    }).then((res) => {
      if (!res.ok) {
        skStatus.textContent = res.body?.error?.message ?? 'Ошибка установки';
        return;
      }
      skName.value = '';
      skUrl.value = '';
      skContent.value = '';
      skStatus.textContent = 'Скилл установлен!';
      void loadSkills();
    });
  });

  function resetLogView(): void {
    setThinking(null);
    progressWrap.hidden = true;
    streamBubble = null;
    welcomeNode = null;
    plan = null;
    planUi = null;
    toolCards.clear();
    log.replaceChildren();
  }

  function renderChatSession(session: ChatSessionEntry): void {
    activeChatId = session.id;
    chatTitleEl.textContent = session.title || 'Новый чат';
    resetLogView();
    if (!session.messages.length) {
      showWelcome();
      return;
    }
    autoScroll = true;
    for (const msg of session.messages) {
      appendMessage(msg.role, msg.text, msg.attachments);
    }
  }

  function renderChatsModalList(): void {
    chList.replaceChildren();
    chSummary.textContent = `${savedChats.length} шт.`;
    if (!savedChats.length) {
      const empty = el('div', 'msg system');
      empty.textContent = 'Пока нет сохранённых чатов.';
      chList.append(empty);
      return;
    }
    for (const c of savedChats) {
      const row = el('div', `plugin-row clickable ${c.id === activeChatId ? 'chat-active' : ''}`);
      const info = el('div', 'plugin-info');
      const name = el('div', 'plugin-name');
      name.textContent = c.title || 'Новый чат';
      const meta = el('div', 'plugin-meta');
      const stamp = formatClock(Date.parse(c.updatedAt) || Date.now());
      meta.textContent = `${c.messageCount} сообщ. · ${stamp}${c.preview ? ` · ${c.preview}` : ''}`;
      info.append(name, meta);
      row.addEventListener('click', (e) => {
        if ((e.target as HTMLElement)?.closest('.plugin-del')) return;
        void selectChat(c.id);
      });

      const delBtn = el('button', 'plugin-del', { type: 'button', title: 'Удалить чат' });
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void deleteChat(c.id);
      });
      row.append(info, delBtn);
      chList.append(row);
    }
  }

  async function refreshChatsListOnly(): Promise<void> {
    if (!cfg) return;
    const res = await api<{ activeChatId?: string; chats?: ChatSummaryEntry[]; activeChat?: ChatSessionEntry }>('/chats');
    if (!res.ok || !res.body) return;
    if (res.body.activeChatId) activeChatId = res.body.activeChatId;
    if (Array.isArray(res.body.chats)) savedChats = res.body.chats;
    if (res.body.activeChat) chatTitleEl.textContent = res.body.activeChat.title || 'Новый чат';
    if (!chatsBackdrop.hidden) renderChatsModalList();
  }

  async function loadChats(forceRender = false): Promise<void> {
    if (!cfg) return;
    const res = await api<{ activeChatId?: string; chats?: ChatSummaryEntry[]; activeChat?: ChatSessionEntry }>('/chats');
    if (!res.ok || !res.body) return;
    if (Array.isArray(res.body.chats)) savedChats = res.body.chats;
    if (res.body.activeChat && ((!chatsHydrated && (welcomeNode || log.children.length === 0)) || forceRender)) {
      chatsHydrated = true;
      renderChatSession(res.body.activeChat);
    } else if (res.body.activeChatId) {
      chatsHydrated = true;
      activeChatId = res.body.activeChatId;
      chatTitleEl.textContent = res.body.activeChat?.title || chatTitleEl.textContent;
    }
    if (!chatsBackdrop.hidden) renderChatsModalList();
  }

  async function createNewChat(): Promise<void> {
    if (!cfg) return;
    const res = await api<{ chat?: ChatSessionEntry; chats?: ChatSummaryEntry[] }>('/chats', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (!res.ok || !res.body?.chat) {
      appendMessage('error', 'Не удалось создать новый чат.');
      return;
    }
    if (Array.isArray(res.body.chats)) savedChats = res.body.chats;
    chatsHydrated = true;
    renderChatSession(res.body.chat);
    closeChatsModal();
    input.focus();
  }

  async function selectChat(id: string): Promise<void> {
    if (!cfg) return;
    const res = await api<{ chat?: ChatSessionEntry; chats?: ChatSummaryEntry[] }>(`/chats/${encodeURIComponent(id)}/select`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (!res.ok || !res.body?.chat) return;
    if (Array.isArray(res.body.chats)) savedChats = res.body.chats;
    chatsHydrated = true;
    renderChatSession(res.body.chat);
    closeChatsModal();
    input.focus();
  }

  async function deleteChat(id: string): Promise<void> {
    if (!cfg) return;
    const res = await api<{ activeChat?: ChatSessionEntry; chats?: ChatSummaryEntry[] }>(`/chats/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!res.ok || !res.body?.activeChat) return;
    if (Array.isArray(res.body.chats)) savedChats = res.body.chats;
    chatsHydrated = true;
    renderChatSession(res.body.activeChat);
    renderChatsModalList();
  }

  function openChatsModal(): void {
    chatsBackdrop.classList.add('open');
    chatsBackdrop.hidden = false;
    renderChatsModalList();
    void refreshChatsListOnly();
  }

  function closeChatsModal(): void {
    chatsBackdrop.classList.remove('open');
    chatsBackdrop.hidden = true;
  }

  attachBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      void handleUploadFiles(fileInput.files);
      fileInput.value = '';
    }
  });
  input.addEventListener('paste', (e) => {
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      void handleUploadFiles(files);
    }
  });
  panel.addEventListener('dragenter', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      dragDepth += 1;
      dropOverlay.hidden = false;
    }
  });
  panel.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  panel.addEventListener('dragleave', () => {
    if (dragDepth > 0) dragDepth -= 1;
    if (dragDepth === 0) dropOverlay.hidden = true;
  });
  panel.addEventListener('drop', (e) => {
    dragDepth = 0;
    dropOverlay.hidden = true;
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      e.preventDefault();
      void handleUploadFiles(e.dataTransfer.files);
    }
  });

  chatsBtn.addEventListener('click', openChatsModal);
  newChatBtn.addEventListener('click', () => void createNewChat());
  chNew.addEventListener('click', () => void createNewChat());
  chClose.addEventListener('click', closeChatsModal);
  chatsBackdrop.addEventListener('click', (e) => { if (e.target === chatsBackdrop) closeChatsModal(); });

  let meterActive = false;
  let meterTimer: number | null = null;
  let meterInFlight = false;
  const dbToPct = (db: unknown): number => {
    const n = Number(db);
    if (!Number.isFinite(n)) return 6;
    return Math.max(6, Math.min(100, Math.round(((n + 60) / 60) * 100)));
  };
  async function pollMeter(): Promise<void> {
    if (!meterActive || meterInFlight || panel.classList.contains('collapsed') || !cfg) return;
    meterInFlight = true;
    try {
      const res = await api<{
        ok?: boolean;
        meter?: {
          silent?: boolean;
          lufs_approx?: number;
          peak_db?: number;
          correlation?: number;
          bands?: Record<string, number>;
        };
      }>('/audio/live?duration_ms=380');
      const m = res.body?.meter;
      if (!res.ok || !m) return;
      if (m.silent) {
        mLufs.textContent = '—';
        mPeak.textContent = 'тишина';
        mCorr.textContent = '—';
        mPhaseDot.className = 'meter-phase-dot';
        for (const elBar of Object.values(mBands)) elBar.style.height = '6%';
        return;
      }
      const peak = Number(m.peak_db ?? -96);
      const lufs = Number(m.lufs_approx ?? -96);
      const corr = Number(m.correlation ?? 1);
      mLufs.textContent = `${lufs.toFixed(1)}`;
      mPeak.textContent = `${peak.toFixed(1)} dB`;
      mCorr.textContent = `${corr.toFixed(2)}`;
      mPhaseDot.className = `meter-phase-dot ${peak >= -0.3 || corr < 0.05 ? 'bad' : corr < 0.3 ? 'warn' : ''}`;
      const b = m.bands ?? {};
      mBands.sub.style.height = `${dbToPct(b['sub_db'])}%`;
      mBands.bass.style.height = `${dbToPct(b['bass_db'])}%`;
      mBands.lowmid.style.height = `${dbToPct(b['low_mid_db'])}%`;
      mBands.mid.style.height = `${dbToPct(b['mid_db'])}%`;
      mBands.pres.style.height = `${dbToPct(b['presence_db'])}%`;
      mBands.air.style.height = `${dbToPct(b['air_db'])}%`;
    } finally {
      meterInFlight = false;
    }
  }
  function setMeterEnabled(on: boolean): void {
    meterActive = on;
    meterBtn.setAttribute('aria-pressed', String(on));
    meterBar.hidden = !on;
    if (meterTimer !== null) {
      window.clearInterval(meterTimer);
      meterTimer = null;
    }
    if (on) {
      void pollMeter();
      meterTimer = window.setInterval(() => void pollMeter(), 1400);
    }
  }
  meterBtn.addEventListener('click', () => setMeterEnabled(!meterActive));

  const runStudioPrompt = (promptText: string): void => {
    input.value = promptText;
    updateCount();
    void sendMessage();
  };
  sbFullTrack.addEventListener('click', () =>
    runStudioPrompt(
      'Собери полноценный трек на 64 такта (сохранив текущий стиль, BPM и каналы, если в проекте уже есть наработки) с интро, куплетом, предропом, дропами, сайдчейном и автосведением (используй full_track_build с mode: "auto")',
    ),
  );
  sbAutomix.addEventListener('click', () =>
    runStudioPrompt('Запусти auto_mix_master и auto_mix_critic (2 итерации) чтобы выровнять баланс, фазу и громкость'),
  );
  sbVocal.addEventListener('click', () =>
    runStudioPrompt('Проанализируй мой последний вокал через vocal_to_chords, подбери аккорды и контр-мелодию в паузах и запусти vocal_beat_session'),
  );
  sbSidechain.addEventListener('click', () =>
    runStudioPrompt('Настрой сайдчейн Kick → 808 (sidechain_setup) и включи Cut Itself на 808'),
  );

  interface SavedChainUi {
    id: string;
    name: string;
    kind: string;
    effects: Array<{ plugin: string; slot: number }>;
  }
  async function loadChainsModal(): Promise<void> {
    chnSummary.textContent = 'загрузка…';
    const res = await api<{ chains?: SavedChainUi[] }>('/chains');
    if (!res.ok || !res.body?.chains) {
      chnSummary.textContent = 'ошибка';
      return;
    }
    const list = res.body.chains;
    chnSummary.textContent = `${list.length} шт.`;
    chnList.replaceChildren();
    if (list.length === 0) {
      const empty = el('div', 'msg system');
      empty.textContent = 'Пока нет сохранённых цепочек. Настрой микшер в FL и нажми «Запомнить цепь».';
      chnList.append(empty);
      return;
    }
    for (const c of list) {
      const row = el('div', 'plugin-row');
      const info = el('div', 'plugin-info');
      const nameEl = el('div', 'plugin-name');
      nameEl.textContent = c.name;
      const metaEl = el('div', 'plugin-meta');
      metaEl.textContent = c.effects.map((e) => e.plugin).join(' + ') || 'уровень / пан';
      info.append(nameEl, metaEl);
      const badge = el('span', 'plugin-badge custom');
      badge.textContent = c.kind;
      const applyBtn = el('button', 'plugin-add', { type: 'button' });
      applyBtn.textContent = 'Применить';
      applyBtn.addEventListener('click', () => {
        const target = chnApplyTarget.value.trim() || 'Master';
        chnStatus.textContent = `применяю «${c.name}» на ${target}…`;
        void api<{ ok?: boolean; result?: string; error?: { message?: string } }>('/chains/apply', {
          method: 'POST',
          body: JSON.stringify({ name: c.name, target }),
        }).then((r) => {
          chnStatus.textContent = r.ok ? (r.body?.result ?? 'Применено!') : (r.body?.error?.message ?? 'Ошибка');
        });
      });
      const delBtn = el('button', 'plugin-del', { type: 'button', title: 'Удалить цепь' });
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', () => {
        void api(`/chains/${encodeURIComponent(c.id)}`, { method: 'DELETE' }).then(() => void loadChainsModal());
      });
      row.append(info, badge, applyBtn, delBtn);
      chnList.append(row);
    }
  }
  function openChainsModal(): void {
    chainsBackdrop.classList.add('open');
    chainsBackdrop.hidden = false;
    chnStatus.textContent = '';
    void loadChainsModal();
  }
  function closeChainsModal(): void {
    chainsBackdrop.classList.remove('open');
    chainsBackdrop.hidden = true;
  }
  sbChains.addEventListener('click', openChainsModal);
  chnCloseBtn.addEventListener('click', closeChainsModal);
  chainsBackdrop.addEventListener('click', (e) => { if (e.target === chainsBackdrop) closeChainsModal(); });
  chnSaveBtn.addEventListener('click', () => {
    const name = chnName.value.trim();
    const target = chnSaveTarget.value.trim() || 'Master';
    const kind = chnKind.value || 'mixer';
    if (!name) { chnStatus.textContent = 'Введи название цепочки'; return; }
    chnStatus.textContent = 'сохраняю…';
    void api<{ ok?: boolean; result?: string; error?: { message?: string } }>('/chains/save', {
      method: 'POST',
      body: JSON.stringify({ name, target, kind }),
    }).then((r) => {
      if (!r.ok) {
        chnStatus.textContent = r.body?.error?.message ?? 'Ошибка сохранения';
        return;
      }
      chnName.value = '';
      chnStatus.textContent = r.body?.result ?? 'Цепочка сохранена!';
      void loadChainsModal();
    });
  });

  settingsBtn.addEventListener('click', openSettings);
  sClose.addEventListener('click', closeSettings);
  sSave.addEventListener('click', () => void saveSettings());
  sScan.addEventListener('click', () => void scanModels());
  settingsBackdrop.addEventListener('click', (e) => { if (e.target === settingsBackdrop) closeSettings(); });
  collapseBtn.addEventListener('click', () => {
    if (panel.classList.contains('collapsed')) {
      expand();
      input.focus();
    } else {
      collapse();
    }
  });

  document.addEventListener(
    'keydown',
    (keyEvent) => {
      if (
        keyEvent.ctrlKey === HOTKEY.ctrl &&
        keyEvent.altKey === HOTKEY.alt &&
        !keyEvent.shiftKey &&
        keyEvent.code === 'KeyG'
      ) {
        keyEvent.preventDefault();
        expand();
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    },
    true,
  );

  if (!cfg) {
    setBanner('cfg', 'Нет window.__FLAI_CFG — панель не подключена к агенту.', 'bad');
    input.disabled = true;
    sendBtn.disabled = true;
    updatePill();
    return;
  }

  updatePill();
  void pollHealth();
  void loadChats();
  healthTimer = window.setInterval(() => void pollHealth(), 5000);
  window.setInterval(() => {
    if (bridge === null && !authFailed) {
      const live = readBridgeStatus();
      if (live) {
        bridge = live;
        updatePill();
      }
    }
  }, 4000);
  void healthTimer;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
