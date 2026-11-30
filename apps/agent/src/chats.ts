// Persistent chat history store for FLAI (%LOCALAPPDATA%\flai\chats.json).
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isRecord } from './config.ts';

export type ChatMessageRole = 'user' | 'assistant' | 'system' | 'error';

export interface ChatAttachmentRef {
  id: string;
  name: string;
  kind: 'image' | 'audio' | 'midi' | 'text';
  summary?: string;
}

export interface ChatMessageRecord {
  id: string;
  role: ChatMessageRole;
  text: string;
  ts: string;
  attachments?: ChatAttachmentRef[];
}

export interface ChatMusicalMeta {
  bpm?: number;
  key?: string;
  styleId?: string;
  totalBars?: number;
  sections?: string[];
}

export interface ChatSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessageRecord[];
  meta?: ChatMusicalMeta;
}

export interface ChatSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  preview: string;
}

const DEFAULT_TITLE = 'Новый чат';
const MAX_CHATS = 50;
const MAX_MESSAGES_PER_CHAT = 200;
const MAX_MESSAGE_CHARS = 8000;

function makeTitleFromPrompt(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return DEFAULT_TITLE;
  return clean.length <= 44 ? clean : `${clean.slice(0, 43)}…`;
}

function makeChat(title = DEFAULT_TITLE): ChatSession {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    title: title.trim() || DEFAULT_TITLE,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

function isValidRole(value: unknown): value is ChatMessageRole {
  return value === 'user' || value === 'assistant' || value === 'system' || value === 'error';
}

function cloneMeta(meta: ChatMusicalMeta | undefined): ChatMusicalMeta | undefined {
  if (!meta) return undefined;
  return {
    ...(meta.bpm !== undefined ? { bpm: meta.bpm } : {}),
    ...(meta.key !== undefined ? { key: meta.key } : {}),
    ...(meta.styleId !== undefined ? { styleId: meta.styleId } : {}),
    ...(meta.totalBars !== undefined ? { totalBars: meta.totalBars } : {}),
    ...(meta.sections ? { sections: [...meta.sections] } : {}),
  };
}

function parseMeta(raw: unknown): ChatMusicalMeta | undefined {
  if (!isRecord(raw)) return undefined;
  const bpm = typeof raw['bpm'] === 'number' && Number.isFinite(raw['bpm']) ? raw['bpm'] : undefined;
  const key = typeof raw['key'] === 'string' && raw['key'].trim() ? raw['key'].trim() : undefined;
  const styleId = typeof raw['styleId'] === 'string' && raw['styleId'].trim() ? raw['styleId'].trim() : undefined;
  const totalBars = typeof raw['totalBars'] === 'number' && Number.isFinite(raw['totalBars']) ? raw['totalBars'] : undefined;
  const sections = Array.isArray(raw['sections'])
    ? raw['sections'].filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 24)
    : undefined;
  if (bpm === undefined && key === undefined && styleId === undefined && totalBars === undefined && (!sections || sections.length === 0)) {
    return undefined;
  }
  return {
    ...(bpm !== undefined ? { bpm } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(styleId !== undefined ? { styleId } : {}),
    ...(totalBars !== undefined ? { totalBars } : {}),
    ...(sections && sections.length > 0 ? { sections } : {}),
  };
}

function cloneChat(chat: ChatSession): ChatSession {
  const meta = cloneMeta(chat.meta);
  return {
    id: chat.id,
    title: chat.title,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    messages: chat.messages.map((m) => ({
      ...m,
      ...(m.attachments ? { attachments: m.attachments.map((a) => ({ ...a })) } : {}),
    })),
    ...(meta ? { meta } : {}),
  };
}

export class ChatStore {
  readonly #path: string;
  #chats: ChatSession[] = [];
  #activeChatId = '';
  #loaded = false;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.#path = path;
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      const raw = JSON.parse(await readFile(this.#path, 'utf8')) as unknown;
      if (isRecord(raw) && Array.isArray(raw['chats'])) {
        const parsed: ChatSession[] = [];
        for (const entry of raw['chats']) {
          if (!isRecord(entry) || typeof entry['id'] !== 'string') continue;
          const msgs: ChatMessageRecord[] = [];
          if (Array.isArray(entry['messages'])) {
            for (const m of entry['messages']) {
              if (!isRecord(m) || !isValidRole(m['role']) || typeof m['text'] !== 'string') continue;
              const rawAtts = Array.isArray(m['attachments']) ? m['attachments'] : [];
              const attachments: ChatAttachmentRef[] = rawAtts
                .filter(
                  (a): a is Record<string, unknown> =>
                    isRecord(a) &&
                    typeof a['id'] === 'string' &&
                    typeof a['name'] === 'string' &&
                    (a['kind'] === 'image' || a['kind'] === 'audio' || a['kind'] === 'midi' || a['kind'] === 'text'),
                )
                .map((a) => ({
                  id: a['id'] as string,
                  name: a['name'] as string,
                  kind: a['kind'] as ChatAttachmentRef['kind'],
                  ...(typeof a['summary'] === 'string' ? { summary: a['summary'] } : {}),
                }));
              msgs.push({
                id: typeof m['id'] === 'string' ? m['id'] : randomUUID(),
                role: m['role'],
                text: m['text'].slice(0, MAX_MESSAGE_CHARS),
                ts: typeof m['ts'] === 'string' ? m['ts'] : new Date().toISOString(),
                ...(attachments.length > 0 ? { attachments } : {}),
              });
            }
          }
          const meta = parseMeta(entry['meta']);
          parsed.push({
            id: entry['id'],
            title: typeof entry['title'] === 'string' && entry['title'].trim() ? entry['title'].trim() : DEFAULT_TITLE,
            createdAt: typeof entry['createdAt'] === 'string' ? entry['createdAt'] : new Date().toISOString(),
            updatedAt: typeof entry['updatedAt'] === 'string' ? entry['updatedAt'] : new Date().toISOString(),
            messages: msgs.slice(-MAX_MESSAGES_PER_CHAT),
            ...(meta ? { meta } : {}),
          });
        }
        this.#chats = parsed.slice(0, MAX_CHATS);
        if (typeof raw['activeChatId'] === 'string') {
          this.#activeChatId = raw['activeChatId'];
        }
      }
    } catch {
      // No saved chats yet or unreadable file — start fresh.
    }
    this.#ensureActive();
  }

  #ensureActive(): void {
    if (this.#chats.length === 0) {
      const fresh = makeChat();
      this.#chats.push(fresh);
      this.#activeChatId = fresh.id;
      return;
    }
    if (!this.#chats.some((c) => c.id === this.#activeChatId)) {
      const sorted = [...this.#chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      this.#activeChatId = sorted[0]!.id;
    }
  }

  #save(): Promise<void> {
    const snapshot = JSON.stringify(
      {
        version: 1,
        activeChatId: this.#activeChatId,
        chats: this.#chats,
      },
      null,
      2,
    );
    const task = this.#writeQueue.then(async () => {
      await mkdir(dirname(this.#path), { recursive: true });
      await writeFile(this.#path, snapshot, 'utf8');
    });
    this.#writeQueue = task.catch(() => {});
    return task;
  }

  activeId(): string {
    this.#ensureActive();
    return this.#activeChatId;
  }

  active(): ChatSession {
    this.#ensureActive();
    const hit = this.#chats.find((c) => c.id === this.#activeChatId) ?? this.#chats[0]!;
    return cloneChat(hit);
  }

  get(id: string): ChatSession | null {
    const hit = this.#chats.find((c) => c.id === id);
    return hit ? cloneChat(hit) : null;
  }

  list(): ChatSummary[] {
    this.#ensureActive();
    return [...this.#chats]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((c) => {
        const last = c.messages[c.messages.length - 1];
        const previewText = last ? last.text.replace(/\s+/g, ' ').trim() : '';
        return {
          id: c.id,
          title: c.title,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
          messageCount: c.messages.length,
          preview: previewText.length <= 72 ? previewText : `${previewText.slice(0, 71)}…`,
        };
      });
  }

  async create(title?: string): Promise<ChatSession> {
    this.#ensureActive();
    const current = this.#chats.find((c) => c.id === this.#activeChatId);
    if (current && current.messages.length === 0 && !title) {
      current.updatedAt = new Date().toISOString();
      await this.#save();
      return cloneChat(current);
    }
    const chat = makeChat(title);
    this.#chats.unshift(chat);
    if (this.#chats.length > MAX_CHATS) {
      this.#chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      this.#chats = this.#chats.slice(0, MAX_CHATS);
    }
    this.#activeChatId = chat.id;
    await this.#save();
    return cloneChat(chat);
  }

  async select(id: string): Promise<ChatSession | null> {
    const hit = this.#chats.find((c) => c.id === id);
    if (!hit) return null;
    this.#activeChatId = hit.id;
    await this.#save();
    return cloneChat(hit);
  }

  async remove(id: string): Promise<ChatSession> {
    this.#chats = this.#chats.filter((c) => c.id !== id);
    this.#ensureActive();
    await this.#save();
    return this.active();
  }

  async append(
    role: ChatMessageRole,
    text: string,
    chatId?: string,
    attachments?: ChatAttachmentRef[],
  ): Promise<ChatMessageRecord | null> {
    const clean = text.trim();
    if (!clean && (!attachments || attachments.length === 0)) return null;
    this.#ensureActive();
    const targetId = chatId ?? this.#activeChatId;
    let chat = this.#chats.find((c) => c.id === targetId);
    if (!chat) {
      chat = this.#chats.find((c) => c.id === this.#activeChatId) ?? this.#chats[0]!;
    }
    const record: ChatMessageRecord = {
      id: randomUUID(),
      role,
      text: clean.slice(0, MAX_MESSAGE_CHARS),
      ts: new Date().toISOString(),
      ...(attachments && attachments.length > 0 ? { attachments: attachments.map((a) => ({ ...a })) } : {}),
    };
    chat.messages.push(record);
    if (chat.messages.length > MAX_MESSAGES_PER_CHAT) {
      chat.messages = chat.messages.slice(-MAX_MESSAGES_PER_CHAT);
    }
    if (role === 'user' && (chat.title === DEFAULT_TITLE || chat.messages.filter((m) => m.role === 'user').length === 1)) {
      chat.title = makeTitleFromPrompt(clean || attachments?.[0]?.name || DEFAULT_TITLE);
    }
    chat.updatedAt = record.ts;
    await this.#save();
    return { ...record };
  }

  async updateMeta(chatId: string | undefined, patch: ChatMusicalMeta): Promise<void> {
    this.#ensureActive();
    const targetId = chatId ?? this.#activeChatId;
    const chat = this.#chats.find((c) => c.id === targetId) ?? this.#chats[0];
    if (!chat) return;
    const prev = chat.meta ?? {};
    const next: ChatMusicalMeta = { ...prev };
    if (typeof patch.bpm === 'number' && Number.isFinite(patch.bpm)) next.bpm = patch.bpm;
    if (typeof patch.key === 'string' && patch.key.trim()) next.key = patch.key.trim();
    if (typeof patch.styleId === 'string' && patch.styleId.trim()) next.styleId = patch.styleId.trim();
    if (typeof patch.totalBars === 'number' && Number.isFinite(patch.totalBars)) next.totalBars = patch.totalBars;
    if (Array.isArray(patch.sections) && patch.sections.length > 0) next.sections = patch.sections.slice(0, 24);
    chat.meta = next;
    await this.#save();
  }

  llmHistory(limit = 16, chatId?: string): Array<{ role: 'user' | 'assistant'; content: string }> {
    this.#ensureActive();
    const targetId = chatId ?? this.#activeChatId;
    const chat = this.#chats.find((c) => c.id === targetId) ?? this.#chats[0];
    if (!chat) return [];
    return chat.messages
      .filter((m): m is ChatMessageRecord & { role: 'user' | 'assistant' } => m.role === 'user' || m.role === 'assistant')
      .slice(-limit)
      .map((m) => ({ role: m.role, content: m.text.slice(0, 2000) }));
  }
}
