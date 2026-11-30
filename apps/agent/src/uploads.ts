// Uploaded media/file store + pure-TS analyzers for WAV/FLAC/MP3, MIDI, images & text.
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { isRecord } from './config.ts';

export type UploadKind = 'image' | 'audio' | 'midi' | 'text';

export interface MidiNoteParsed {
  pitch: number;
  start: number;
  length: number;
  velocity: number;
}

export interface MidiTrackParsed {
  name: string;
  notes: MidiNoteParsed[];
}

export interface MidiFileParsed {
  format: number;
  ticksPerBeat: number;
  bpm: number | null;
  tracks: MidiTrackParsed[];
  totalNotes: number;
  bars: number;
}

export interface AudioAnalysis {
  format: string;
  sampleRate?: number;
  channels?: number;
  bitDepth?: number;
  bitrateKbps?: number;
  durationSec?: number;
  rmsDb?: number;
  peakDb?: number;
  clipping?: boolean;
  bpmHint?: number;
  keyHint?: string;
  detectedBpm?: number;
  detectedKey?: string;
  roleHint?: 'vocal' | 'beat' | 'bass' | 'drums' | 'melody';
  id3Title?: string;
  id3Artist?: string;
}

export interface UploadRecord {
  id: string;
  name: string;
  storedName: string;
  kind: UploadKind;
  mime: string;
  size: number;
  path: string;
  flPath?: string;
  flBrowserPath?: string;
  createdAt: string;
  summary: string;
  audio?: AudioAnalysis;
  midi?: {
    format: number;
    bpm: number | null;
    tracks: Array<{ index: number; name: string; notes: number }>;
    totalNotes: number;
    bars: number;
  };
  textPreview?: string;
}

export interface PromptAttachmentContext {
  id: string;
  name: string;
  kind: UploadKind;
  summary: string;
  path: string;
  flBrowserPath?: string;
  textPreview?: string;
  imageDataUrl?: string;
}

const IMAGE_EXTS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const AUDIO_EXTS: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
};

const MIDI_EXTS = new Set(['.mid', '.midi']);
const TEXT_EXTS = new Set(['.txt', '.md', '.json', '.lrc', '.csv', '.py']);

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const MAX_MIDI_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_UPLOADS = 120;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function dbFromLinear(x: number): number {
  if (!Number.isFinite(x) || x <= 1e-6) return -96;
  return round1(20 * Math.log10(x));
}

function sanitizeFileName(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/')).trim();
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/\s+/g, ' ').trim();
  return cleaned || `file_${Date.now()}`;
}

function classifyUpload(name: string, mimeRaw: string): { kind: UploadKind; mime: string } {
  const ext = extname(name).toLowerCase();
  const mime = mimeRaw.split(';')[0]?.trim().toLowerCase() ?? '';
  if (IMAGE_EXTS[ext] || mime.startsWith('image/')) {
    return { kind: 'image', mime: IMAGE_EXTS[ext] ?? (mime || 'image/png') };
  }
  if (MIDI_EXTS.has(ext) || mime === 'audio/midi' || mime === 'audio/x-midi') {
    return { kind: 'midi', mime: 'audio/midi' };
  }
  if (AUDIO_EXTS[ext] || mime.startsWith('audio/')) {
    return { kind: 'audio', mime: AUDIO_EXTS[ext] ?? (mime || 'audio/wav') };
  }
  if (TEXT_EXTS.has(ext) || mime.startsWith('text/') || mime === 'application/json') {
    return { kind: 'text', mime: mime || 'text/plain' };
  }
  throw new Error(`Неподдерживаемый формат файла «${name}». Поддерживаются фото (PNG/JPG/WEBP), аудио (WAV/MP3/FLAC/OGG), MIDI (.mid) и текст (.txt/.lrc/.md/.json).`);
}

function extractFilenameHints(name: string): Pick<AudioAnalysis, 'bpmHint' | 'keyHint' | 'roleHint'> {
  const hints: Pick<AudioAnalysis, 'bpmHint' | 'keyHint' | 'roleHint'> = {};
  const bpmMatch = /(?:^|[^0-9])(6\d|7\d|8\d|9\d|1\d\d|20\d)\s*bpm/i.exec(name)
    ?? /(?:^|[_\-\s])(7\d|8\d|9\d|1[0-9]\d)(?=[_\-\s.]|$)/.exec(name);
  if (bpmMatch?.[1]) {
    const bpm = Number(bpmMatch[1]);
    if (bpm >= 50 && bpm <= 220) hints.bpmHint = bpm;
  }
  const keyMatch = /(?:^|[_\-\s])([A-G][#b]?m?)(?=[_\-\s.]|$)/.exec(name);
  if (keyMatch?.[1]) {
    const rawKey = keyMatch[1];
    // Avoid matching common single letters like 'a' inside words unless capitalized or sharp/minor.
    if (rawKey.length >= 2 || /^[A-G]$/.test(rawKey)) {
      hints.keyHint = rawKey[0]!.toUpperCase() + rawKey.slice(1);
    }
  }
  const lower = name.toLowerCase();
  if (/vocal|vox|acapella|acap|вокал|акапелл|voice|lead_v/.test(lower)) hints.roleHint = 'vocal';
  else if (/bass|808|sub/.test(lower)) hints.roleHint = 'bass';
  else if (/drum|kick|snare|hat|loop|perc|топлуп/.test(lower)) hints.roleHint = 'drums';
  else if (/melody|synth|guitar|piano|keys|arp|мелод/.test(lower)) hints.roleHint = 'melody';
  else if (/beat|instrumental|master|mix|минус|бит/.test(lower)) hints.roleHint = 'beat';
  return hints;
}

function analyzeWav(buf: Buffer): Partial<AudioAnalysis> {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return {};
  }
  let offset = 12;
  let audioFormat = 1;
  let channels = 0;
  let sampleRate = 0;
  let bitDepth = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && bodyStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(bodyStart);
      channels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitDepth = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, Math.max(0, buf.length - bodyStart));
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (sampleRate <= 0 || channels <= 0 || bitDepth <= 0 || dataOffset < 0) {
    return { format: 'WAV' };
  }

  const bytesPerSample = Math.max(1, Math.floor(bitDepth / 8));
  const frameSize = bytesPerSample * channels;
  const totalFrames = Math.floor(dataSize / frameSize);
  const durationSec = round2(totalFrames / sampleRate);

  let sumSq = 0;
  let peak = 0;
  let count = 0;
  const maxSamplesToScan = 2_000_000;
  const totalSamples = Math.floor(dataSize / bytesPerSample);
  const stride = Math.max(1, Math.floor(totalSamples / maxSamplesToScan));

  for (let s = 0; s < totalSamples; s += stride) {
    const pos = dataOffset + s * bytesPerSample;
    if (pos + bytesPerSample > buf.length) break;
    let sample = 0;
    if (audioFormat === 3 && bitDepth === 32) {
      sample = buf.readFloatLE(pos);
    } else if (audioFormat === 1 && bitDepth === 16) {
      sample = buf.readInt16LE(pos) / 32768;
    } else if (audioFormat === 1 && bitDepth === 24) {
      let v = buf[pos]! | (buf[pos + 1]! << 8) | (buf[pos + 2]! << 16);
      if (v & 0x800000) v |= ~0xffffff;
      sample = v / 8388608;
    } else if (audioFormat === 1 && bitDepth === 32) {
      sample = buf.readInt32LE(pos) / 2147483648;
    } else if (audioFormat === 1 && bitDepth === 8) {
      sample = (buf[pos]! - 128) / 128;
    } else {
      break;
    }
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
    sumSq += sample * sample;
    count += 1;
  }

  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;

  // Extract a bounded mono buffer (<=12s, downsampled to ~16-24kHz) for pure-TS key/BPM detection.
  let detectedKey: string | undefined;
  let detectedBpm: number | undefined;
  if (totalFrames >= sampleRate / 2 && sampleRate >= 8000) {
    const decim = Math.max(1, Math.floor(sampleRate / 22_050));
    const effRate = sampleRate / decim;
    const maxWindowFrames = Math.min(totalFrames, Math.floor(sampleRate * 12));
    const startFrame = totalFrames > maxWindowFrames * 1.3 ? Math.floor((totalFrames - maxWindowFrames) / 3) : 0;
    const outLen = Math.floor(maxWindowFrames / decim);
    if (outLen >= 2048) {
      const mono = new Float64Array(outLen);
      for (let i = 0; i < outLen; i += 1) {
        const frameIdx = startFrame + i * decim;
        let acc = 0;
        let chRead = 0;
        for (let ch = 0; ch < channels; ch += 1) {
          const pos = dataOffset + frameIdx * frameSize + ch * bytesPerSample;
          if (pos + bytesPerSample > buf.length) break;
          let sample = 0;
          if (audioFormat === 3 && bitDepth === 32) sample = buf.readFloatLE(pos);
          else if (audioFormat === 1 && bitDepth === 16) sample = buf.readInt16LE(pos) / 32768;
          else if (audioFormat === 1 && bitDepth === 24) {
            let v = buf[pos]! | (buf[pos + 1]! << 8) | (buf[pos + 2]! << 16);
            if (v & 0x800000) v |= ~0xffffff;
            sample = v / 8388608;
          } else if (audioFormat === 1 && bitDepth === 32) sample = buf.readInt32LE(pos) / 2147483648;
          else if (audioFormat === 1 && bitDepth === 8) sample = (buf[pos]! - 128) / 128;
          else break;
          acc += sample;
          chRead += 1;
        }
        mono[i] = chRead > 0 ? acc / chRead : 0;
      }
      const detected = detectKeyAndBpm(mono, effRate);
      detectedKey = detected.detectedKey;
      detectedBpm = detected.detectedBpm;
    }
  }

  return {
    format: `WAV ${bitDepth}-bit`,
    sampleRate,
    channels,
    bitDepth,
    durationSec,
    ...(count > 0 ? { rmsDb: dbFromLinear(rms), peakDb: dbFromLinear(peak), clipping: peak >= 0.999 } : {}),
    ...(detectedKey ? { detectedKey } : {}),
    ...(detectedBpm ? { detectedBpm } : {}),
  };
}

function analyzeFlac(buf: Buffer): Partial<AudioAnalysis> {
  if (buf.length < 42 || buf.toString('ascii', 0, 4) !== 'fLaC') return { format: 'FLAC' };
  const blockType = buf[4]! & 0x7f;
  if (blockType !== 0) return { format: 'FLAC' };
  const s = 8; // start of STREAMINFO (34 bytes)
  const b10 = buf[s + 10]!;
  const b11 = buf[s + 11]!;
  const b12 = buf[s + 12]!;
  const b13 = buf[s + 13]!;
  const b14 = buf[s + 14]!;
  const b15 = buf[s + 15]!;
  const b16 = buf[s + 16]!;
  const b17 = buf[s + 17]!;

  const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
  const channels = ((b12 >> 1) & 0x07) + 1;
  const bitDepth = (((b12 & 0x01) << 4) | (b13 >> 4)) + 1;
  const totalSamples =
    ((b13 & 0x0f) * 2 ** 32) +
    ((b14 << 24) >>> 0) +
    (b15 << 16) +
    (b16 << 8) +
    b17;

  return {
    format: `FLAC ${bitDepth}-bit`,
    ...(sampleRate > 0 ? { sampleRate } : {}),
    channels,
    bitDepth,
    ...(sampleRate > 0 && totalSamples > 0 ? { durationSec: round2(totalSamples / sampleRate) } : {}),
  };
}

function decodeSynchsafe(buf: Buffer, offset: number): number {
  return (
    ((buf[offset]! & 0x7f) << 21) |
    ((buf[offset + 1]! & 0x7f) << 14) |
    ((buf[offset + 2]! & 0x7f) << 7) |
    (buf[offset + 3]! & 0x7f)
  );
}

function analyzeMp3(buf: Buffer): Partial<AudioAnalysis> {
  let offset = 0;
  let id3Title: string | undefined;
  let id3Artist: string | undefined;
  let bpmHint: number | undefined;
  let keyHint: string | undefined;

  if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'ID3') {
    const version = buf[3]!;
    const tagSize = decodeSynchsafe(buf, 6);
    const end = Math.min(buf.length, 10 + tagSize);
    let pos = 10;
    if (version >= 3) {
      while (pos + 10 <= end) {
        const frameId = buf.toString('ascii', pos, pos + 4);
        if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
        const size = version === 4 ? decodeSynchsafe(buf, pos + 4) : buf.readUInt32BE(pos + 4);
        if (size <= 0 || pos + 10 + size > end) break;
        const enc = buf[pos + 10]!;
        const textBuf = buf.subarray(pos + 11, pos + 10 + size);
        const text = (enc === 1 || enc === 2
          ? textBuf.toString('utf16le')
          : textBuf.toString('utf8')
        ).replace(/\0+/g, '').trim();
        if (frameId === 'TIT2' && text) id3Title = text;
        else if (frameId === 'TPE1' && text) id3Artist = text;
        else if (frameId === 'TBPM' && Number.isFinite(Number(text))) bpmHint = Math.round(Number(text));
        else if (frameId === 'TKEY' && text) keyHint = text;
        pos += 10 + size;
      }
    }
    offset = end;
  }

  let sampleRate: number | undefined;
  let bitrateKbps: number | undefined;
  let channels: number | undefined;
  const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const RATES_V1 = [44100, 48000, 32000, 0];
  const RATES_V2 = [22050, 24000, 16000, 0];
  const RATES_V25 = [11025, 12000, 8000, 0];

  for (let i = offset; i + 4 < Math.min(buf.length, offset + 65536); i += 1) {
    if (buf[i] === 0xff && (buf[i + 1]! & 0xe0) === 0xe0) {
      const versionBits = (buf[i + 1]! >> 3) & 0x03;
      const layerBits = (buf[i + 1]! >> 1) & 0x03;
      const brIndex = (buf[i + 2]! >> 4) & 0x0f;
      const srIndex = (buf[i + 2]! >> 2) & 0x03;
      const chMode = (buf[i + 3]! >> 6) & 0x03;
      if (versionBits === 1 || layerBits !== 1 || brIndex === 0 || brIndex === 15 || srIndex === 3) continue;
      const isV1 = versionBits === 3;
      bitrateKbps = isV1 ? BITRATES_V1_L3[brIndex] : BITRATES_V2_L3[brIndex];
      sampleRate = isV1 ? RATES_V1[srIndex] : versionBits === 2 ? RATES_V2[srIndex] : RATES_V25[srIndex];
      channels = chMode === 3 ? 1 : 2;
      break;
    }
  }

  const audioBytes = Math.max(0, buf.length - offset);
  const durationSec = bitrateKbps && bitrateKbps > 0 ? round2((audioBytes * 8) / (bitrateKbps * 1000)) : undefined;
  return {
    format: 'MP3',
    ...(sampleRate ? { sampleRate } : {}),
    ...(channels ? { channels } : {}),
    ...(bitrateKbps ? { bitrateKbps } : {}),
    ...(durationSec ? { durationSec } : {}),
    ...(id3Title ? { id3Title } : {}),
    ...(id3Artist ? { id3Artist } : {}),
    ...(bpmHint ? { bpmHint } : {}),
    ...(keyHint ? { keyHint } : {}),
  };
}

function analyzeAudio(name: string, buf: Buffer): AudioAnalysis {
  const ext = extname(name).toLowerCase();
  const hints = extractFilenameHints(name);
  let base: Partial<AudioAnalysis> = { format: ext.replace('.', '').toUpperCase() || 'AUDIO' };
  if (ext === '.wav' || (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF')) {
    base = analyzeWav(buf);
  } else if (ext === '.flac' || (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'fLaC')) {
    base = analyzeFlac(buf);
  } else if (ext === '.mp3' || buf.toString('ascii', 0, 3) === 'ID3') {
    base = analyzeMp3(buf);
  }
  return {
    format: base.format ?? (ext.replace('.', '').toUpperCase() || 'AUDIO'),
    ...hints,
    ...base,
    ...(base.bpmHint
      ? { bpmHint: base.bpmHint }
      : hints.bpmHint
        ? { bpmHint: hints.bpmHint }
        : base.detectedBpm
          ? { bpmHint: base.detectedBpm }
          : {}),
    ...(base.keyHint
      ? { keyHint: base.keyHint }
      : hints.keyHint
        ? { keyHint: hints.keyHint }
        : base.detectedKey
          ? { keyHint: base.detectedKey }
          : {}),
  };
}

function readVlq(buf: Buffer, state: { pos: number }, end: number): number {
  let value = 0;
  for (let i = 0; i < 4 && state.pos < end; i += 1) {
    const byte = buf[state.pos++]!;
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) break;
  }
  return value;
}

/** Pure-TS Standard MIDI File (SMF Type 0 / Type 1) parser. */
export function parseMidiFile(buf: Buffer): MidiFileParsed {
  if (buf.length < 14 || buf.toString('ascii', 0, 4) !== 'MThd') {
    throw new Error('Файл не является корректным Standard MIDI (.mid)');
  }
  const headerLen = buf.readUInt32BE(4);
  const format = buf.readUInt16BE(8);
  const numTracks = buf.readUInt16BE(10);
  const division = buf.readUInt16BE(12);
  if (division & 0x8000) {
    throw new Error('SMPTE timecode MIDI пока не поддерживается');
  }
  const ticksPerBeat = Math.max(1, division);
  let pos = 8 + headerLen;
  let bpm: number | null = null;
  const tracks: MidiTrackParsed[] = [];

  for (let t = 0; t < numTracks && pos + 8 <= buf.length; t += 1) {
    const chunkId = buf.toString('ascii', pos, pos + 4);
    const chunkLen = buf.readUInt32BE(pos + 4);
    const end = Math.min(buf.length, pos + 8 + chunkLen);
    pos += 8;
    if (chunkId !== 'MTrk') {
      pos = end;
      continue;
    }

    const state = { pos };
    let absTick = 0;
    let runningStatus = 0;
    let trackName = `Track ${tracks.length + 1}`;
    const active = new Map<string, { startTick: number; velocity: number }>();
    const notes: MidiNoteParsed[] = [];

    while (state.pos < end) {
      const delta = readVlq(buf, state, end);
      absTick += delta;
      if (state.pos >= end) break;
      let status = buf[state.pos]!;
      if (status < 0x80) {
        status = runningStatus;
      } else {
        state.pos += 1;
        if (status < 0xf0) runningStatus = status;
      }

      const type = status & 0xf0;
      const ch = status & 0x0f;

      if (status === 0xff) {
        if (state.pos >= end) break;
        const metaType = buf[state.pos++]!;
        const len = readVlq(buf, state, end);
        const dataEnd = Math.min(end, state.pos + len);
        if (metaType === 0x03) {
          const decoded = buf.subarray(state.pos, dataEnd).toString('utf8').replace(/\0+/g, '').trim();
          if (decoded) trackName = decoded;
        } else if (metaType === 0x51 && dataEnd - state.pos >= 3 && bpm === null) {
          const usPerBeat = (buf[state.pos]! << 16) | (buf[state.pos + 1]! << 8) | buf[state.pos + 2]!;
          if (usPerBeat > 0) bpm = Math.round(60_000_000 / usPerBeat);
        }
        state.pos = dataEnd;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) {
        const len = readVlq(buf, state, end);
        state.pos = Math.min(end, state.pos + len);
        continue;
      }

      if (type === 0x90 || type === 0x80) {
        if (state.pos + 1 >= end) break;
        const pitch = buf[state.pos++]! & 0x7f;
        const velocity = buf[state.pos++]! & 0x7f;
        const key = `${ch}:${pitch}`;
        if (type === 0x90 && velocity > 0) {
          const prev = active.get(key);
          if (prev) {
            const lenBeats = Math.max(0.05, round2((absTick - prev.startTick) / ticksPerBeat));
            notes.push({
              pitch,
              start: round2(prev.startTick / ticksPerBeat),
              length: lenBeats,
              velocity: prev.velocity,
            });
          }
          active.set(key, { startTick: absTick, velocity });
        } else {
          const prev = active.get(key);
          if (prev) {
            active.delete(key);
            const lenBeats = Math.max(0.05, round2((absTick - prev.startTick) / ticksPerBeat));
            notes.push({
              pitch,
              start: round2(prev.startTick / ticksPerBeat),
              length: lenBeats,
              velocity: prev.velocity,
            });
          }
        }
      } else if (type === 0xc0 || type === 0xd0) {
        state.pos = Math.min(end, state.pos + 1);
      } else if (type === 0xa0 || type === 0xb0 || type === 0xe0) {
        state.pos = Math.min(end, state.pos + 2);
      } else {
        break;
      }
    }

    for (const [key, prev] of active) {
      const pitch = Number(key.split(':')[1] ?? 60);
      notes.push({
        pitch,
        start: round2(prev.startTick / ticksPerBeat),
        length: 0.5,
        velocity: prev.velocity,
      });
    }
    notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    if (notes.length > 0) tracks.push({ name: trackName, notes });
    pos = end;
  }

  const totalNotes = tracks.reduce((sum, tr) => sum + tr.notes.length, 0);
  const maxBeat = tracks.reduce(
    (max, tr) => tr.notes.reduce((m, n) => Math.max(m, n.start + n.length), max),
    0,
  );
  return {
    format,
    ticksPerBeat,
    bpm,
    tracks,
    totalNotes,
    bars: Math.max(1, Math.ceil(maxBeat / 4)),
  };
}

export interface WavSpectrum {
  subDb: number;
  lowDb: number;
  midDb: number;
  highDb: number;
  rmsDb: number;
  peakDb: number;
  crestDb: number;
}

const CHROMA_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88] as const;
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17] as const;

function goertzelMagExact(samples: Float64Array, sampleRate: number, freq: number): number {
  const n = samples.length;
  if (n < 64 || freq <= 0 || freq >= sampleRate * 0.45) return 0;
  const w = (2 * Math.PI * freq) / sampleRate;
  const coeff = 2 * Math.cos(w);
  let q0 = 0;
  let q1 = 0;
  let q2 = 0;
  for (let i = 0; i < n; i += 1) {
    q0 = coeff * q1 - q2 + samples[i]!;
    q2 = q1;
    q1 = q0;
  }
  const magSq = Math.max(0, q1 * q1 + q2 * q2 - q1 * q2 * coeff);
  return Math.sqrt(magSq) / (n / 2);
}

function pearsonCorr(a: readonly number[], b: readonly number[], shift: number): number {
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < 12; i += 1) {
    meanA += a[(i + shift) % 12]!;
    meanB += b[i]!;
  }
  meanA /= 12;
  meanB /= 12;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < 12; i += 1) {
    const da = a[(i + shift) % 12]! - meanA;
    const db = b[i]! - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  return den > 1e-12 ? num / den : 0;
}

/**
 * Pure-TS chromagram (Krumhansl-Schmuckler) key/scale + onset-autocorrelation BPM detector.
 */
export function detectKeyAndBpm(
  mono: Float64Array,
  sampleRate: number,
): { detectedKey?: string; detectedBpm?: number } {
  if (sampleRate < 4000 || mono.length < 1024) return {};

  // 1) Key & Scale via 12-bin chromagram over octaves 2..5 (C2..B5)
  let detectedKey: string | undefined;
  const keyLen = Math.min(mono.length, 32_768);
  if (keyLen >= 1024) {
    const start = mono.length > keyLen ? Math.floor((mono.length - keyLen) / 2) : 0;
    const win = new Float64Array(keyLen);
    let energy = 0;
    for (let i = 0; i < keyLen; i += 1) {
      const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (keyLen - 1)));
      const s = mono[start + i]! * hann;
      win[i] = s;
      energy += s * s;
    }
    if (energy / keyLen > 1e-8) {
      const chroma = new Array<number>(12).fill(0);
      let chromaSum = 0;
      for (let midi = 36; midi <= 83; midi += 1) {
        const freq = 440 * 2 ** ((midi - 69) / 12);
        const mag = goertzelMagExact(win, sampleRate, freq);
        chroma[midi % 12]! += mag;
        chromaSum += mag;
      }
      if (chromaSum > 1e-6) {
        let bestCorr = -1;
        let bestKey = '';
        for (let tonic = 0; tonic < 12; tonic += 1) {
          const maj = pearsonCorr(chroma, KS_MAJOR, tonic);
          if (maj > bestCorr) {
            bestCorr = maj;
            bestKey = CHROMA_NAMES[tonic]!;
          }
          const min = pearsonCorr(chroma, KS_MINOR, tonic);
          if (min > bestCorr) {
            bestCorr = min;
            bestKey = `${CHROMA_NAMES[tonic]!}m`;
          }
        }
        if (bestCorr > 0.3 && bestKey) {
          detectedKey = bestKey;
        }
      }
    }
  }

  // 2) BPM via 10ms RMS onset envelope + autocorrelation across 65..185 BPM
  let detectedBpm: number | undefined;
  const hop = Math.max(1, Math.round(sampleRate * 0.01));
  const fps = sampleRate / hop;
  const frames = Math.floor(mono.length / hop);
  if (frames >= Math.ceil(fps * 2)) {
    const env = new Float64Array(frames);
    for (let f = 0; f < frames; f += 1) {
      const base = f * hop;
      let sumSq = 0;
      for (let j = 0; j < hop; j += 1) {
        const s = mono[base + j]!;
        sumSq += s * s;
      }
      env[f] = Math.sqrt(sumSq / hop);
    }
    const onset = new Float64Array(frames);
    let maxOnset = 0;
    let onsetMean = 0;
    for (let f = 1; f < frames; f += 1) {
      const diff = Math.max(0, env[f]! - env[f - 1]!);
      onset[f] = diff;
      onsetMean += diff;
      if (diff > maxOnset) maxOnset = diff;
    }
    onsetMean /= frames;
    if (maxOnset > 1e-4) {
      const minLag = Math.max(2, Math.floor((60 * fps) / 185));
      const maxLag = Math.min(Math.floor(frames / 2), Math.ceil((60 * fps) / 65));
      if (maxLag > minLag + 2) {
        const ac = new Float64Array(maxLag + 2);
        let posSum = 0;
        let posCount = 0;
        for (let lag = minLag; lag <= maxLag; lag += 1) {
          let sum = 0;
          const limit = frames - lag;
          for (let f = 0; f < limit; f += 1) {
            sum += (onset[f]! - onsetMean) * (onset[f + lag]! - onsetMean);
          }
          const val = sum / limit;
          ac[lag] = val;
          if (val > 0) {
            posSum += val;
            posCount += 1;
          }
        }
        const meanPos = posCount > 0 ? posSum / posCount : 0;
        let bestLag = -1;
        let bestScore = 0;
        for (let lag = minLag; lag <= maxLag; lag += 1) {
          const val = ac[lag]!;
          if (val <= 0) continue;
          const bpmCandidate = (60 * fps) / lag;
          const tempoBias = bpmCandidate >= 85 && bpmCandidate <= 160 ? 1.08 : 1.0;
          const doubleLag = lag * 2;
          const subSupport = doubleLag <= maxLag && ac[doubleLag]! > 0 ? 0.25 * ac[doubleLag]! : 0;
          const score = (val + subSupport) * tempoBias;
          if (score > bestScore) {
            bestScore = score;
            bestLag = lag;
          }
        }
        if (bestLag > 0 && meanPos > 0 && ac[bestLag]! / meanPos > 1.25) {
          let refinedLag = bestLag;
          if (bestLag > minLag && bestLag < maxLag) {
            const y0 = ac[bestLag - 1]!;
            const y1 = ac[bestLag]!;
            const y2 = ac[bestLag + 1]!;
            const denom = 2 * (y0 - 2 * y1 + y2);
            if (Math.abs(denom) > 1e-12) {
              const delta = (y0 - y2) / denom;
              if (Math.abs(delta) < 0.75) refinedLag += delta;
            }
          }
          const bpm = Math.round((60 * fps) / refinedLag);
          if (bpm >= 65 && bpm <= 185) detectedBpm = bpm;
        }
      }
    }
  }

  return {
    ...(detectedKey ? { detectedKey } : {}),
    ...(detectedBpm ? { detectedBpm } : {}),
  };
}

function goertzelDb(samples: Float64Array, sampleRate: number, freq: number): number {
  const n = samples.length;
  if (n < 64 || freq >= sampleRate * 0.45) return -96;
  const k = Math.max(1, Math.round((n * freq) / sampleRate));
  const w = (2 * Math.PI * k) / n;
  const coeff = 2 * Math.cos(w);
  let q0 = 0;
  let q1 = 0;
  let q2 = 0;
  for (let i = 0; i < n; i += 1) {
    q0 = coeff * q1 - q2 + samples[i]!;
    q2 = q1;
    q1 = q0;
  }
  const magSq = Math.max(0, q1 * q1 + q2 * q2 - q1 * q2 * coeff);
  const mag = Math.sqrt(magSq) / (n / 2);
  return dbFromLinear(mag);
}

/** Decodes a WAV buffer into a bounded mono Float64Array, optionally downsampling to ~targetRate. */
export function decodeWavMono(
  buf: Buffer,
  maxSeconds = 60,
  targetRate = 11_025,
  centerWindow = false,
): { mono: Float64Array; sampleRate: number; durationSec: number; totalDurationSec: number } | null {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let offset = 12;
  let audioFormat = 1;
  let channels = 0;
  let sampleRate = 0;
  let bitDepth = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && bodyStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(bodyStart);
      channels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitDepth = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, Math.max(0, buf.length - bodyStart));
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  if (sampleRate <= 0 || channels <= 0 || bitDepth <= 0 || dataOffset < 0) return null;

  const bytesPerSample = Math.max(1, Math.floor(bitDepth / 8));
  const frameSize = bytesPerSample * channels;
  const totalFrames = Math.floor(dataSize / frameSize);
  if (totalFrames < 64) return null;

  const totalDurationSec = round2(totalFrames / sampleRate);
  const decim = targetRate > 0 ? Math.max(1, Math.floor(sampleRate / targetRate)) : 1;
  const effRate = sampleRate / decim;
  const maxFrames = Math.min(totalFrames, Math.floor(sampleRate * Math.max(1, maxSeconds)));
  const startFrame = centerWindow && totalFrames > maxFrames * 1.3 ? Math.floor((totalFrames - maxFrames) / 3) : 0;
  const outLen = Math.floor(maxFrames / decim);
  if (outLen < 64) return null;

  const mono = new Float64Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const frameIdx = startFrame + i * decim;
    let acc = 0;
    let chRead = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      const pos = dataOffset + frameIdx * frameSize + ch * bytesPerSample;
      if (pos + bytesPerSample > buf.length) break;
      let sample = 0;
      if (audioFormat === 3 && bitDepth === 32) sample = buf.readFloatLE(pos);
      else if (audioFormat === 1 && bitDepth === 16) sample = buf.readInt16LE(pos) / 32768;
      else if (audioFormat === 1 && bitDepth === 24) {
        let v = buf[pos]! | (buf[pos + 1]! << 8) | (buf[pos + 2]! << 16);
        if (v & 0x800000) v |= ~0xffffff;
        sample = v / 8388608;
      } else if (audioFormat === 1 && bitDepth === 32) sample = buf.readInt32LE(pos) / 2147483648;
      else if (audioFormat === 1 && bitDepth === 8) sample = (buf[pos]! - 128) / 128;
      else break;
      acc += sample;
      chRead += 1;
    }
    mono[i] = chRead > 0 ? acc / chRead : 0;
  }
  return { mono, sampleRate: effRate, durationSec: round2(outLen / effRate), totalDurationSec };
}

export interface VocalBarProfile {
  bar: number;
  activeRatio: number;
  isPause: boolean;
  dominantPitchClass: number | null;
  dominantMidi: number | null;
  suggestedChord: string;
  chordRootPc: number;
  chordQuality: 'min' | 'maj' | 'dim';
}

export interface VocalPhraseGap {
  bar: number;
  startBeat: number;
  endBeat: number;
  durationBeats: number;
}

export interface VocalContourAnalysis {
  bpm: number;
  key: string;
  isMinor: boolean;
  rootPc: number;
  totalBars: number;
  bars: VocalBarProfile[];
  phraseGaps: VocalPhraseGap[];
  vocalRangeMidi: [number, number] | null;
}

export interface ReferenceSection {
  name: string;
  kind: 'intro' | 'verse' | 'predrop' | 'hook' | 'bridge' | 'outro';
  startBar: number;
  bars: number;
  energy: number;
  rmsDb: number;
}

export interface ReferenceSpectrum6 {
  subDb: number;
  bassDb: number;
  lowMidDb: number;
  midDb: number;
  presenceDb: number;
  airDb: number;
  rmsDb: number;
  peakDb: number;
  crestDb: number;
}

export interface ReferenceStructureAnalysis {
  bpm: number;
  key: string;
  totalBars: number;
  sections: ReferenceSection[];
  spectrum: ReferenceSpectrum6;
  energyCurve: number[];
}

function parseKeyRootAndMode(rawKey: string | undefined): { key: string; rootPc: number; isMinor: boolean } {
  const clean = (rawKey ?? 'Am').trim();
  const m = /^([A-G][#b]?)(.*)$/i.exec(clean);
  if (!m) return { key: 'Am', rootPc: 9, isMinor: true };
  const map: Record<string, number> = {
    C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5,
    'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11,
  };
  const letter = m[1]![0]!.toUpperCase() + m[1]!.slice(1);
  const rootPc = map[letter] ?? 9;
  const isMinor = /m/i.test(m[2] ?? '') && !/maj/i.test(m[2] ?? '');
  return { key: `${CHROMA_NAMES[rootPc]!}${isMinor ? 'm' : ''}`, rootPc, isMinor };
}

function yinPitchHz(frame: Float64Array, sampleRate: number): number | null {
  const minHz = 85;
  const maxHz = 720;
  const minTau = Math.max(4, Math.floor(sampleRate / maxHz));
  const maxTau = Math.min(Math.floor(frame.length / 2), Math.ceil(sampleRate / minHz));
  if (maxTau <= minTau + 2) return null;

  const diff = new Float64Array(maxTau + 1);
  const limit = frame.length - maxTau;
  for (let tau = 1; tau <= maxTau; tau += 1) {
    let sum = 0;
    for (let i = 0; i < limit; i += 1) {
      const d = frame[i]! - frame[i + tau]!;
      sum += d * d;
    }
    diff[tau] = sum;
  }

  const cmndf = new Float64Array(maxTau + 1);
  cmndf[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau <= maxTau; tau += 1) {
    runningSum += diff[tau]!;
    cmndf[tau] = runningSum > 1e-12 ? (diff[tau]! * tau) / runningSum : 1;
  }

  let bestTau = -1;
  for (let tau = minTau; tau < maxTau; tau += 1) {
    if (cmndf[tau]! < 0.25) {
      while (tau + 1 <= maxTau && cmndf[tau + 1]! < cmndf[tau]!) {
        tau += 1;
      }
      bestTau = tau;
      break;
    }
  }
  if (bestTau < 0) {
    let minVal = 1;
    for (let tau = minTau; tau <= maxTau; tau += 1) {
      if (cmndf[tau]! < minVal) {
        minVal = cmndf[tau]!;
        bestTau = tau;
      }
    }
    if (minVal >= 0.3) return null;
  }
  if (bestTau <= 0) return null;

  let refined = bestTau;
  if (bestTau > minTau && bestTau < maxTau) {
    const y0 = cmndf[bestTau - 1]!;
    const y1 = cmndf[bestTau]!;
    const y2 = cmndf[bestTau + 1]!;
    const denom = 2 * (y0 - 2 * y1 + y2);
    if (Math.abs(denom) > 1e-12) {
      const delta = (y0 - y2) / denom;
      if (Math.abs(delta) < 0.75) refined += delta;
    }
  }
  const hz = sampleRate / refined;
  return hz >= minHz && hz <= maxHz ? hz : null;
}

/**
 * Pure-TS YIN F0 pitch contour + phrase-gap analyzer for vocal stems/acapellas.
 * Produces bar-by-bar diatonic chord matches and silent call-and-response windows.
 */
export function analyzeVocalContour(buf: Buffer, bpmHint?: number, keyHint?: string): VocalContourAnalysis | null {
  const decoded = decodeWavMono(buf, 60, 11_025, false);
  if (!decoded) return null;
  const { mono, sampleRate } = decoded;
  const detected = !bpmHint || !keyHint ? detectKeyAndBpm(mono, sampleRate) : {};
  const bpm = Math.round(Math.max(55, Math.min(205, bpmHint ?? detected.detectedBpm ?? 130)));
  const keySpec = parseKeyRootAndMode(keyHint ?? detected.detectedKey ?? 'Am');

  const frameSize = Math.max(256, Math.round(sampleRate * 0.04));
  const hop = Math.max(128, Math.round(sampleRate * 0.02));
  const numFrames = Math.floor((mono.length - frameSize) / hop) + 1;
  if (numFrames < 4) return null;

  const rmsList = new Float64Array(numFrames);
  let peakRms = 0;
  for (let f = 0; f < numFrames; f += 1) {
    const base = f * hop;
    let sumSq = 0;
    for (let j = 0; j < frameSize; j += 1) {
      const s = mono[base + j]!;
      sumSq += s * s;
    }
    const r = Math.sqrt(sumSq / frameSize);
    rmsList[f] = r;
    if (r > peakRms) peakRms = r;
  }

  const voicedThresh = Math.max(peakRms * 0.08, 0.008);
  const frameMidis = new Int16Array(numFrames).fill(-1);
  const frameVoiced = new Uint8Array(numFrames);
  let minMidi = 127;
  let maxMidi = -1;

  for (let f = 0; f < numFrames; f += 1) {
    if (rmsList[f]! < voicedThresh) continue;
    frameVoiced[f] = 1;
    const base = f * hop;
    const sub = mono.subarray(base, base + frameSize);
    const hz = yinPitchHz(sub, sampleRate);
    if (hz) {
      const midi = Math.max(24, Math.min(108, Math.round(69 + 12 * Math.log2(hz / 440))));
      frameMidis[f] = midi;
      if (midi < minMidi) minMidi = midi;
      if (midi > maxMidi) maxMidi = midi;
    }
  }

  const beatSec = 60 / bpm;
  const barSec = beatSec * 4;
  const totalBars = Math.max(4, Math.min(32, Math.max(1, Math.ceil(decoded.durationSec / barSec))));

  const scaleIntervals = keySpec.isMinor ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  const qualities: Array<'min' | 'maj' | 'dim'> = keySpec.isMinor
    ? ['min', 'dim', 'maj', 'min', 'min', 'maj', 'maj']
    : ['maj', 'min', 'min', 'maj', 'maj', 'min', 'dim'];
  const diatonicChords = scaleIntervals.map((iv, idx) => {
    const r = (keySpec.rootPc + iv) % 12;
    const q = qualities[idx]!;
    const tones = q === 'maj' ? [r, (r + 4) % 12, (r + 7) % 12]
      : q === 'min' ? [r, (r + 3) % 12, (r + 7) % 12]
        : [r, (r + 3) % 12, (r + 6) % 12];
    const suffix = q === 'min' ? 'm' : q === 'dim' ? 'dim' : '';
    return { idx, rootPc: r, quality: q, tones, name: `${CHROMA_NAMES[r]!}${suffix}` };
  });

  const bars: VocalBarProfile[] = [];
  for (let b = 0; b < totalBars; b += 1) {
    const t0 = b * barSec;
    const t1 = (b + 1) * barSec;
    let totalF = 0;
    let voicedF = 0;
    const pcWeights = new Float64Array(12);
    const midiPool: number[] = [];

    for (let f = 0; f < numFrames; f += 1) {
      const t = (f * hop) / sampleRate;
      if (t < t0 || t >= t1) continue;
      totalF += 1;
      if (frameVoiced[f]) voicedF += 1;
      const m = frameMidis[f]!;
      if (m >= 0) {
        pcWeights[m % 12]! += rmsList[f]! + 0.05;
        midiPool.push(m);
      }
    }

    const activeRatio = totalF > 0 ? round2(voicedF / totalF) : 0;
    const isPause = activeRatio < 0.14 || midiPool.length === 0;

    let dominantPitchClass: number | null = null;
    let dominantMidi: number | null = null;
    if (!isPause) {
      let bestPc = 0;
      let bestW = -1;
      for (let pc = 0; pc < 12; pc += 1) {
        if (pcWeights[pc]! > bestW) {
          bestW = pcWeights[pc]!;
          bestPc = pc;
        }
      }
      dominantPitchClass = bestPc;
      midiPool.sort((a, b2) => a - b2);
      dominantMidi = midiPool[Math.floor(midiPool.length / 2)]!;
    }

    // Select diatonic chord matching dominantPitchClass + musical phrasing weight
    let bestChord = diatonicChords[0]!;
    if (dominantPitchClass !== null) {
      let bestScore = -999;
      for (const ch of diatonicChords) {
        let score = 0;
        if (ch.rootPc === dominantPitchClass) score += 5;
        else if (ch.tones[2] === dominantPitchClass) score += 4;
        else if (ch.tones[1] === dominantPitchClass) score += 3.5;
        // Penalize minor-second clash with chord root or third
        if ((dominantPitchClass - ch.rootPc + 12) % 12 === 1) score -= 4;
        if ((ch.tones[1]! - dominantPitchClass + 12) % 12 === 1) score -= 2.5;
        // Prefer tonic / submediant / subdominant / dominant stability on structural bars
        if (b % 4 === 0 && ch.idx === 0) score += 1.8;
        if (b % 4 === 3 && (ch.idx === 4 || ch.idx === 6)) score += 1.4;
        if (ch.idx === 5 || ch.idx === 3) score += 0.6;
        if (score > bestScore) {
          bestScore = score;
          bestChord = ch;
        }
      }
    } else {
      const cycle = [0, 5, 3, 4];
      bestChord = diatonicChords[cycle[b % cycle.length]!] ?? diatonicChords[0]!;
    }

    bars.push({
      bar: b + 1,
      activeRatio,
      isPause,
      dominantPitchClass,
      dominantMidi,
      suggestedChord: bestChord.name,
      chordRootPc: bestChord.rootPc,
      chordQuality: bestChord.quality,
    });
  }

  // Detect contiguous silent phrase gaps >= 1.5 beats
  const phraseGaps: VocalPhraseGap[] = [];
  const maxFramesWindow = Math.min(numFrames, Math.ceil((totalBars * barSec * sampleRate) / hop));
  let silentStartF = -1;
  const closeGap = (endF: number): void => {
    if (silentStartF < 0) return;
    const startSec = (silentStartF * hop) / sampleRate;
    const endSec = (endF * hop) / sampleRate;
    const startTotalBeats = startSec / beatSec;
    const endTotalBeats = endSec / beatSec;
    const durBeats = endTotalBeats - startTotalBeats;
    if (durBeats >= 1.5) {
      const bar = Math.floor(startTotalBeats / 4) + 1;
      const startBeat = round2(startTotalBeats % 4);
      const endBeat = round2(startBeat + Math.min(4 - startBeat, durBeats));
      phraseGaps.push({ bar, startBeat, endBeat, durationBeats: round2(durBeats) });
    }
    silentStartF = -1;
  };
  for (let f = 0; f < maxFramesWindow; f += 1) {
    if (!frameVoiced[f]) {
      if (silentStartF < 0) silentStartF = f;
    } else {
      closeGap(f);
    }
  }
  closeGap(maxFramesWindow);

  return {
    bpm,
    key: keySpec.key,
    isMinor: keySpec.isMinor,
    rootPc: keySpec.rootPc,
    totalBars,
    bars,
    phraseGaps: phraseGaps.slice(0, 32),
    vocalRangeMidi: maxMidi >= minMidi ? [minMidi, maxMidi] : null,
  };
}

/** Computes 6-band spectral energy + dynamics from WAV PCM/float. */
export function analyzeWavSpectrum6(buf: Buffer): ReferenceSpectrum6 | null {
  const decoded = decodeWavMono(buf, 12, 0, true);
  if (!decoded) return null;
  const { mono, sampleRate } = decoded;
  const sliceLen = Math.min(mono.length, 131_072);
  const start = mono.length > sliceLen ? Math.floor((mono.length - sliceLen) / 2) : 0;
  const win = mono.subarray(start, start + sliceLen);
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < win.length; i += 1) {
    const v = win[i]!;
    sumSq += v * v;
    const av = Math.abs(v);
    if (av > peak) peak = av;
  }
  const rmsDb = dbFromLinear(Math.sqrt(sumSq / win.length));
  const peakDb = dbFromLinear(peak);
  const avg = (freqs: number[]): number =>
    round1(freqs.reduce((s, f) => s + goertzelDb(win, sampleRate, f), 0) / freqs.length);

  return {
    subDb: avg([42, 60, 78]),
    bassDb: avg([110, 150, 195]),
    lowMidDb: avg([280, 380, 500]),
    midDb: avg([750, 1100, 1600]),
    presenceDb: avg([2400, 3300, 4400]),
    airDb: avg([6500, 9000, 11500]),
    rmsDb,
    peakDb,
    crestDb: round1(peakDb - rmsDb),
  };
}

/**
 * Reference track deconstructor: extracts section timeline (Intro/Verse/Pre-Drop/Hook/Bridge/Outro),
 * normalized 4-bar RMS energy curve, BPM/Key, and 6-band spectral profile.
 */
export function analyzeReferenceStructure(
  buf: Buffer,
  bpmHint?: number,
  keyHint?: string,
): ReferenceStructureAnalysis | null {
  const decoded = decodeWavMono(buf, 180, 11_025, false);
  const spectrum = analyzeWavSpectrum6(buf);
  if (!decoded || !spectrum) return null;

  const { mono, sampleRate } = decoded;
  const detected = !bpmHint || !keyHint ? detectKeyAndBpm(mono, sampleRate) : {};
  const bpm = Math.round(Math.max(60, Math.min(200, bpmHint ?? detected.detectedBpm ?? 140)));
  const keySpec = parseKeyRootAndMode(keyHint ?? detected.detectedKey ?? 'Am');

  const barSec = (4 * 60) / bpm;
  const blockBars = 4;
  const blockSamples = Math.max(1024, Math.round(barSec * blockBars * sampleRate));
  const numBlocks = Math.max(4, Math.min(24, Math.max(1, Math.floor(mono.length / blockSamples))));

  const rmsList: number[] = [];
  for (let b = 0; b < numBlocks; b += 1) {
    const start = Math.min(mono.length - 1, b * blockSamples);
    const end = Math.min(mono.length, start + blockSamples);
    let sumSq = 0;
    for (let i = start; i < end; i += 1) {
      const s = mono[i]!;
      sumSq += s * s;
    }
    const rms = end > start ? Math.sqrt(sumSq / (end - start)) : 0;
    rmsList.push(rms);
  }

  const minRms = Math.min(...rmsList);
  const maxRms = Math.max(...rmsList);
  const span = Math.max(1e-5, maxRms - minRms);
  const energies = rmsList.map((r) => round2((r - minRms) / span));
  const rmsDbs = rmsList.map((r) => dbFromLinear(r));

  const kinds: Array<ReferenceSection['kind']> = energies.map((e, i) => {
    const nextE = energies[i + 1] ?? 0;
    if (i === 0 && e < 0.55) return 'intro';
    if (i === numBlocks - 1 && e < 0.55) return 'outro';
    if (e < 0.65 && nextE >= 0.7) return 'predrop';
    if (e >= 0.68) return 'hook';
    if (i > 2 && i < numBlocks - 1 && e < 0.45 && energies.slice(0, i).some((x) => x >= 0.68)) return 'bridge';
    return 'verse';
  });

  // Merge adjacent blocks of identical kind (max 16 bars per section)
  const sections: ReferenceSection[] = [];
  const counts: Record<string, number> = {};
  const labelMap: Record<ReferenceSection['kind'], string> = {
    intro: 'Intro',
    verse: 'Verse',
    predrop: 'Pre-Drop',
    hook: 'Hook',
    bridge: 'Bridge',
    outro: 'Outro',
  };

  for (let i = 0; i < numBlocks; i += 1) {
    const kind = kinds[i]!;
    const prev = sections[sections.length - 1];
    if (prev && prev.kind === kind && prev.bars < 16) {
      prev.bars += blockBars;
      prev.energy = round2((prev.energy + energies[i]!) / 2);
      prev.rmsDb = round1((prev.rmsDb + rmsDbs[i]!) / 2);
    } else {
      counts[kind] = (counts[kind] ?? 0) + 1;
      const num = counts[kind]!;
      const baseName = labelMap[kind];
      const name = kind === 'verse' || kind === 'hook' ? `${baseName} ${num}` : baseName;
      sections.push({
        name,
        kind,
        startBar: i * blockBars + 1,
        bars: blockBars,
        energy: energies[i]!,
        rmsDb: rmsDbs[i]!,
      });
    }
  }

  return {
    bpm,
    key: keySpec.key,
    totalBars: numBlocks * blockBars,
    sections,
    spectrum,
    energyCurve: energies,
  };
}

/** Computes 4-band spectral energy (Sub 60Hz, Low 180Hz, Mid 1kHz, High 6kHz) + dynamics from WAV PCM/float. */
export function analyzeWavSpectrum(buf: Buffer): WavSpectrum | null {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let offset = 12;
  let audioFormat = 1;
  let channels = 0;
  let sampleRate = 0;
  let bitDepth = 0;
  let dataOffset = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && bodyStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(bodyStart);
      channels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitDepth = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, Math.max(0, buf.length - bodyStart));
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  if (sampleRate <= 0 || channels <= 0 || bitDepth <= 0 || dataOffset < 0) return null;

  const bytesPerSample = Math.max(1, Math.floor(bitDepth / 8));
  const frameSize = bytesPerSample * channels;
  const totalFrames = Math.floor(dataSize / frameSize);
  const takeFrames = Math.min(totalFrames, 131_072);
  if (takeFrames < 64) return null;

  const startFrame = totalFrames > takeFrames ? Math.floor((totalFrames - takeFrames) / 2) : 0;
  const mono = new Float64Array(takeFrames);
  let sumSq = 0;
  let peak = 0;

  for (let i = 0; i < takeFrames; i += 1) {
    let acc = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      const pos = dataOffset + (startFrame + i) * frameSize + ch * bytesPerSample;
      if (pos + bytesPerSample > buf.length) break;
      let sample = 0;
      if (audioFormat === 3 && bitDepth === 32) sample = buf.readFloatLE(pos);
      else if (audioFormat === 1 && bitDepth === 16) sample = buf.readInt16LE(pos) / 32768;
      else if (audioFormat === 1 && bitDepth === 24) {
        let v = buf[pos]! | (buf[pos + 1]! << 8) | (buf[pos + 2]! << 16);
        if (v & 0x800000) v |= ~0xffffff;
        sample = v / 8388608;
      } else if (audioFormat === 1 && bitDepth === 32) sample = buf.readInt32LE(pos) / 2147483648;
      else if (audioFormat === 1 && bitDepth === 8) sample = (buf[pos]! - 128) / 128;
      acc += sample;
    }
    const val = acc / channels;
    mono[i] = val;
    const abs = Math.abs(val);
    if (abs > peak) peak = abs;
    sumSq += val * val;
  }

  const rmsDb = dbFromLinear(Math.sqrt(sumSq / takeFrames));
  const peakDb = dbFromLinear(peak);
  const avg = (freqs: number[]): number =>
    round1(freqs.reduce((s, f) => s + goertzelDb(mono, sampleRate, f), 0) / freqs.length);

  return {
    subDb: avg([50, 65, 80]),
    lowDb: avg([140, 185, 240]),
    midDb: avg([700, 1000, 1600]),
    highDb: avg([4500, 6500, 9000]),
    rmsDb,
    peakDb,
    crestDb: round1(peakDb - rmsDb),
  };
}

function summarizeUpload(rec: Pick<UploadRecord, 'kind' | 'size' | 'audio' | 'midi' | 'textPreview'>): string {
  if (rec.kind === 'image') return `Изображение (${Math.max(1, Math.round(rec.size / 1024))} КБ)`;
  if (rec.kind === 'audio' && rec.audio) {
    const a = rec.audio;
    const parts = [a.format];
    if (a.durationSec !== undefined) parts.push(`${a.durationSec}с`);
    if (a.sampleRate) parts.push(`${a.sampleRate} Гц`);
    if (a.rmsDb !== undefined) parts.push(`RMS ${a.rmsDb} dB`);
    if (a.peakDb !== undefined) parts.push(`Peak ${a.peakDb} dB${a.clipping ? ' (клип!)' : ''}`);
    if (a.bpmHint) parts.push(`${a.bpmHint} BPM${a.detectedBpm && a.detectedBpm === a.bpmHint ? ' (авто)' : ''}`);
    if (a.keyHint) parts.push(`тон ${a.keyHint}${a.detectedKey && a.detectedKey === a.keyHint ? ' (авто)' : ''}`);
    if (a.roleHint) parts.push(`роль:${a.roleHint}`);
    return parts.join(', ');
  }
  if (rec.kind === 'midi' && rec.midi) {
    const m = rec.midi;
    const parts = [`MIDI (${m.totalNotes} нот, ${m.bars} такт.)`];
    if (m.bpm) parts.push(`${m.bpm} BPM`);
    if (m.tracks.length > 1) parts.push(`${m.tracks.length} дорож.`);
    return parts.join(', ');
  }
  return `Текст (${rec.size} Б)`;
}

function defaultFlAudioDir(): string {
  return join(homedir(), 'Documents', 'Image-Line', 'FL Studio', 'Audio');
}

export class UploadStore {
  readonly #dir: string;
  readonly #indexPath: string;
  readonly #flAudioRoot: string | null;
  #records: UploadRecord[] = [];
  #loaded = false;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(dir: string, flAudioRoot: string | null = defaultFlAudioDir()) {
    this.#dir = dir;
    this.#indexPath = join(dir, 'index.json');
    this.#flAudioRoot = flAudioRoot;
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      const raw = JSON.parse(await readFile(this.#indexPath, 'utf8')) as unknown;
      if (isRecord(raw) && Array.isArray(raw['files'])) {
        this.#records = raw['files'].filter(
          (entry): entry is UploadRecord => isRecord(entry) && typeof entry['id'] === 'string' && typeof entry['path'] === 'string',
        );
      }
    } catch {
      this.#records = [];
    }
  }

  #saveIndex(): Promise<void> {
    const snapshot = JSON.stringify({ version: 1, files: this.#records.slice(0, MAX_UPLOADS) }, null, 2);
    const task = this.#writeQueue.then(async () => {
      await mkdir(this.#dir, { recursive: true });
      await writeFile(this.#indexPath, snapshot, 'utf8');
    });
    this.#writeQueue = task.catch(() => {});
    return task;
  }

  list(limit = 30): UploadRecord[] {
    return this.#records.slice(0, limit).map((r) => ({ ...r }));
  }

  get(id: string): UploadRecord | null {
    const hit = this.#records.find((r) => r.id === id);
    return hit ? { ...hit } : null;
  }

  find(idOrName: string): UploadRecord | null {
    const q = idOrName.trim();
    if (!q) return null;
    const exactId = this.#records.find((r) => r.id === q);
    if (exactId) return { ...exactId };
    const lower = q.toLowerCase();
    const exactName = this.#records.find((r) => r.name.toLowerCase() === lower);
    if (exactName) return { ...exactName };
    const partial = this.#records.find((r) => r.name.toLowerCase().includes(lower));
    return partial ? { ...partial } : null;
  }

  async save(input: { name: string; mime?: string; buffer: Buffer }): Promise<UploadRecord> {
    await this.load();
    const cleanName = sanitizeFileName(input.name);
    const { kind, mime } = classifyUpload(cleanName, input.mime ?? '');
    const maxBytes =
      kind === 'image'
        ? MAX_IMAGE_BYTES
        : kind === 'audio'
          ? MAX_AUDIO_BYTES
          : kind === 'midi'
            ? MAX_MIDI_BYTES
            : MAX_TEXT_BYTES;
    if (input.buffer.length === 0) throw new Error('Файл пустой');
    if (input.buffer.length > maxBytes) {
      throw new Error(`Файл слишком большой (лимит для ${kind}: ${Math.round(maxBytes / (1024 * 1024))} МБ)`);
    }

    await mkdir(this.#dir, { recursive: true });
    const id = randomUUID();
    const storedName = `${id.slice(0, 8)}_${cleanName}`;
    const filePath = join(this.#dir, storedName);
    await writeFile(filePath, input.buffer);

    let flPath: string | undefined;
    let flBrowserPath: string | undefined;
    if (kind === 'audio' && this.#flAudioRoot) {
      const rootExists = await stat(this.#flAudioRoot).then((s) => s.isDirectory()).catch(() => false);
      if (rootExists) {
        const flSub = join(this.#flAudioRoot, 'FLAI');
        await mkdir(flSub, { recursive: true });
        flPath = join(flSub, cleanName);
        await copyFile(filePath, flPath).catch(() => {
          flPath = undefined;
        });
        if (flPath) flBrowserPath = `Audio/FLAI/${cleanName}`;
      }
    }

    let audio: AudioAnalysis | undefined;
    let midi: UploadRecord['midi'] | undefined;
    let textPreview: string | undefined;

    if (kind === 'audio') {
      audio = analyzeAudio(cleanName, input.buffer);
    } else if (kind === 'midi') {
      const parsed = parseMidiFile(input.buffer);
      midi = {
        format: parsed.format,
        bpm: parsed.bpm,
        tracks: parsed.tracks.map((tr, index) => ({ index, name: tr.name, notes: tr.notes.length })),
        totalNotes: parsed.totalNotes,
        bars: parsed.bars,
      };
    } else if (kind === 'text') {
      textPreview = input.buffer.toString('utf8').slice(0, 12_000);
    }

    const baseRec: UploadRecord = {
      id,
      name: cleanName,
      storedName,
      kind,
      mime,
      size: input.buffer.length,
      path: filePath,
      createdAt: new Date().toISOString(),
      summary: '',
      ...(flPath ? { flPath } : {}),
      ...(flBrowserPath ? { flBrowserPath } : {}),
      ...(audio ? { audio } : {}),
      ...(midi ? { midi } : {}),
      ...(textPreview !== undefined ? { textPreview } : {}),
    };
    baseRec.summary = summarizeUpload(baseRec);

    this.#records.unshift(baseRec);
    if (this.#records.length > MAX_UPLOADS) this.#records = this.#records.slice(0, MAX_UPLOADS);
    await this.#saveIndex();
    return { ...baseRec };
  }

  async readBuffer(id: string): Promise<Buffer> {
    const rec = this.get(id);
    if (!rec) throw new Error(`Файл «${id}» не найден`);
    return readFile(rec.path);
  }

  async readImageDataUrl(id: string): Promise<string | null> {
    const rec = this.get(id);
    if (!rec || rec.kind !== 'image') return null;
    const buf = await readFile(rec.path).catch(() => null);
    if (!buf) return null;
    return `data:${rec.mime};base64,${buf.toString('base64')}`;
  }

  async buildPromptContext(ids: string[]): Promise<PromptAttachmentContext[]> {
    const out: PromptAttachmentContext[] = [];
    for (const id of ids.slice(0, 6)) {
      const rec = this.get(id);
      if (!rec) continue;
      const imageDataUrl = rec.kind === 'image' ? (await this.readImageDataUrl(rec.id)) ?? undefined : undefined;
      out.push({
        id: rec.id,
        name: rec.name,
        kind: rec.kind,
        summary: rec.summary,
        path: rec.path,
        ...(rec.flBrowserPath ? { flBrowserPath: rec.flBrowserPath } : {}),
        ...(rec.textPreview !== undefined ? { textPreview: rec.textPreview } : {}),
        ...(imageDataUrl ? { imageDataUrl } : {}),
      });
    }
    return out;
  }
}
