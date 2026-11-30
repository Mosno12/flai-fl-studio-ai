// Producer skills manager: reads built-in skills from repo/skills and user
// skills from %LOCALAPPDATA%\flai\skills, supports reading and installing via
// direct markdown or HTTPS URL.
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface SkillSummary {
  name: string;
  description: string;
  source: 'builtin' | 'user';
  path: string;
}

export interface SkillInstallInput {
  name: string;
  description?: string | undefined;
  content?: string | undefined;
  url?: string | undefined;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_SKILL_BYTES = 200 * 1024;

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function parseFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!match || !match[1]) {
    const firstHeading = /^#\s+(.+)$/m.exec(raw)?.[1]?.trim();
    return { name: fallbackName, description: firstHeading || 'Пользовательский скилл продюсера' };
  }
  const block = match[1];
  const nameLine = /^name:\s*(.+)$/m.exec(block)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  const descLine = /^description:\s*(.+)$/m.exec(block)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  return {
    name: nameLine || fallbackName,
    description: descLine || 'Скилл FLAI',
  };
}

function ensureFrontmatter(raw: string, name: string, description?: string): string {
  const trimmed = raw.trim();
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(trimmed)) return `${trimmed}\n`;
  const desc = (description?.trim() || 'Пользовательский скилл для FLAI').replace(/\r?\n/g, ' ');
  return `---\nname: ${name}\ndescription: ${desc}\n---\n\n${trimmed}\n`;
}

async function scanDir(dir: string, source: 'builtin' | 'user'): Promise<SkillSummary[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: SkillSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = join(dir, entry.name, 'SKILL.md');
    try {
      const raw = await readFile(skillPath, 'utf8');
      const meta = parseFrontmatter(raw, entry.name);
      out.push({
        name: normalizeSlug(meta.name) || entry.name,
        description: meta.description,
        source,
        path: skillPath,
      });
    } catch {
      // ignore directories without readable SKILL.md
    }
  }
  return out;
}

export class SkillStore {
  readonly builtinDir: string;
  readonly userDir: string;

  constructor(builtinDir: string, userDir: string) {
    this.builtinDir = builtinDir;
    this.userDir = userDir;
  }

  async list(): Promise<SkillSummary[]> {
    const [builtins, user] = await Promise.all([
      scanDir(this.builtinDir, 'builtin'),
      scanDir(this.userDir, 'user'),
    ]);
    const map = new Map<string, SkillSummary>();
    for (const skill of builtins) map.set(skill.name, skill);
    for (const skill of user) map.set(skill.name, skill);
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async read(rawName: string): Promise<{ skill: SkillSummary; content: string }> {
    const slug = normalizeSlug(rawName);
    if (!SLUG_RE.test(slug)) {
      throw new Error(`Некорректное имя скилла «${rawName}»`);
    }
    const all = await this.list();
    const hit = all.find((item) => item.name === slug);
    if (!hit) {
      throw new Error(`Скилл «${slug}» не найден. Доступны: ${all.map((s) => s.name).join(', ') || 'нет'}`);
    }
    const content = await readFile(hit.path, 'utf8');
    return { skill: hit, content };
  }

  async install(input: SkillInstallInput): Promise<SkillSummary> {
    const slug = normalizeSlug(input.name);
    if (!SLUG_RE.test(slug)) {
      throw new Error('Имя скилла должно содержать латиницу/цифры/дефисы (например: uk-drill-mix)');
    }
    let body = typeof input.content === 'string' ? input.content.trim() : '';
    const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
    if (rawUrl) {
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new Error('Некорректный URL скилла');
      }
      if (parsed.protocol !== 'https:') {
        throw new Error('Разрешены только https:// ссылки для загрузки скиллов');
      }
      const res = await fetch(parsed.toString(), {
        headers: { Accept: 'text/plain, text/markdown, */*' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new Error(`Не удалось скачать скилл (HTTP ${res.status})`);
      }
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_SKILL_BYTES) {
        throw new Error('Скилл превышает лимит 200 КБ');
      }
      body = text.trim();
    }
    if (!body) {
      throw new Error('Передай content (текст инструкции) или url (https://.../SKILL.md)');
    }
    if (Buffer.byteLength(body, 'utf8') > MAX_SKILL_BYTES) {
      throw new Error('Скилл превышает лимит 200 КБ');
    }
    const finalText = ensureFrontmatter(body, slug, input.description);
    const dir = join(this.userDir, slug);
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'SKILL.md');
    await writeFile(file, finalText, 'utf8');
    const meta = parseFrontmatter(finalText, slug);
    return {
      name: slug,
      description: meta.description,
      source: 'user',
      path: file,
    };
  }

  async remove(rawName: string): Promise<void> {
    const slug = normalizeSlug(rawName);
    if (!SLUG_RE.test(slug)) {
      throw new Error(`Некорректное имя скилла «${rawName}»`);
    }
    const userSkills = await scanDir(this.userDir, 'user');
    if (!userSkills.some((s) => s.name === slug)) {
      throw new Error(`Пользовательский скилл «${slug}» не найден (встроенные удалять нельзя)`);
    }
    await rm(join(this.userDir, slug), { recursive: true, force: true });
  }
}
