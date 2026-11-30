// Pure-TypeScript studio DSP synthesizer for tuned 808s, Memphis cowbell, trap/boom-bap drums, and risers/FX.
// Zero external dependencies; writes clean 24-bit PCM WAV files normalized to -0.8 dBFS.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type OneShotKind =
  | '808_spinz'
  | '808_dist'
  | 'cowbell'
  | 'kick'
  | 'snare'
  | 'clap'
  | 'hihat'
  | 'hihat_open'
  | 'riser'
  | 'sub_drop'
  | 'fx_impact';

export interface SynthOneShotOptions {
  kind: OneShotKind;
  note?: string;
  bpm?: number;
  bars?: number;
  drive?: number;
  decay?: number;
  seed?: number;
  sampleRate?: number;
}

export interface SynthOneShotResult {
  buffer: Buffer;
  durationSec: number;
  sampleRate: number;
  channels: number;
  pitchHz?: number;
  fileName: string;
}

const NOTE_SEMITONES: Record<string, number> = {
  c: 0, 'c#': 1, db: 1, d: 2, 'd#': 3, eb: 3, e: 4, f: 5,
  'f#': 6, gb: 6, g: 7, 'g#': 8, ab: 8, a: 9, 'a#': 10, bb: 10, b: 11,
};

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function parseNoteToHz(note: string | undefined, defaultOctave: number): number {
  const clean = (note ?? '').trim().replace(/\s*(minor|min|major|maj|m)$/i, '');
  const m = /^([A-Ga-g][#b]?)(-?\d)?$/.exec(clean);
  if (!m) {
    const midi = (defaultOctave + 1) * 12; // C in defaultOctave
    return 440 * 2 ** ((midi - 69) / 12);
  }
  const pc = NOTE_SEMITONES[m[1]!.toLowerCase()] ?? 0;
  const oct = m[2] !== undefined ? clamp(Number(m[2]), 0, 7) : defaultOctave;
  const midi = (oct + 1) * 12 + pc;
  return 440 * 2 ** ((midi - 69) / 12);
}

function writeWav24(left: Float64Array, right: Float64Array | null, sampleRate: number): Buffer {
  const channels = right ? 2 : 1;
  const numFrames = left.length;

  let peak = 0;
  for (let i = 0; i < numFrames; i += 1) {
    const al = Math.abs(left[i]!);
    if (al > peak) peak = al;
    if (right) {
      const ar = Math.abs(right[i]!);
      if (ar > peak) peak = ar;
    }
  }
  const targetLinear = 10 ** (-0.8 / 20); // -0.8 dBFS headroom
  const gain = peak > 1e-6 ? targetLinear / peak : 1;

  const dataBytes = numFrames * channels * 3;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 3, 28);
  buf.writeUInt16LE(channels * 3, 32);
  buf.writeUInt16LE(24, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  let pos = 44;
  const writeSample = (val: number): void => {
    const s = clamp(val * gain, -0.999999, 0.999999);
    let q = Math.round(s * 8388607);
    if (q < 0) q += 0x1000000;
    buf[pos++] = q & 0xff;
    buf[pos++] = (q >> 8) & 0xff;
    buf[pos++] = (q >> 16) & 0xff;
  };

  for (let i = 0; i < numFrames; i += 1) {
    writeSample(left[i]!);
    if (right) writeSample(right[i]!);
  }
  return buf;
}

function applyFadeOut(buf: Float64Array, sampleRate: number, fadeSec: number): void {
  const fadeSamples = Math.min(buf.length, Math.max(32, Math.round(fadeSec * sampleRate)));
  const start = buf.length - fadeSamples;
  for (let i = 0; i < fadeSamples; i += 1) {
    const u = i / fadeSamples;
    buf[start + i]! *= 0.5 * (1 + Math.cos(Math.PI * u));
  }
}

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function makeBandpass(freq: number, q: number, sr: number): BiquadCoeffs {
  const w0 = (2 * Math.PI * clamp(freq, 20, sr * 0.45)) / sr;
  const alpha = Math.sin(w0) / (2 * Math.max(0.2, q));
  const a0 = 1 + alpha;
  return {
    b0: alpha / a0,
    b1: 0,
    b2: -alpha / a0,
    a1: (-2 * Math.cos(w0)) / a0,
    a2: (1 - alpha) / a0,
  };
}

function makeHighpass(freq: number, q: number, sr: number): BiquadCoeffs {
  const w0 = (2 * Math.PI * clamp(freq, 20, sr * 0.45)) / sr;
  const cosW = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.max(0.2, q));
  const a0 = 1 + alpha;
  return {
    b0: ((1 + cosW) / 2) / a0,
    b1: (-(1 + cosW)) / a0,
    b2: ((1 + cosW) / 2) / a0,
    a1: (-2 * cosW) / a0,
    a2: (1 - alpha) / a0,
  };
}

function runBiquad(input: Float64Array, c: BiquadCoeffs): Float64Array {
  const out = new Float64Array(input.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < input.length; i += 1) {
    const x0 = input[i]!;
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

function slugNote(note: string | undefined): string {
  const clean = (note ?? '').trim().replace(/[^A-Za-z0-9#b]/g, '');
  return clean || 'C';
}

export function synthesizeOneShotWav(opts: SynthOneShotOptions): SynthOneShotResult {
  const kind = opts.kind;
  const sr = clamp(Math.round(opts.sampleRate ?? 44100), 22050, 96000);
  const bpm = clamp(opts.bpm ?? 140, 50, 220);
  const drive = clamp(opts.drive ?? 0.45, 0, 1);
  const rng = mulberry32(opts.seed ?? 2026);
  const safeSlug = slugNote(opts.note);

  if (kind === '808_spinz' || kind === '808_dist') {
    const baseHz = clamp(parseNoteToHz(opts.note ?? 'C1', 1), 27.5, 110);
    const dur = clamp(opts.decay ?? (kind === '808_spinz' ? 1.6 : 1.4), 0.35, 3.5);
    const len = Math.round(dur * sr);
    const buf = new Float64Array(len);
    let phase = 0;
    const satAmt = kind === '808_dist' ? 2.4 + drive * 5.2 : 1.2 + drive * 3.4;
    const tau = dur * (kind === '808_spinz' ? 0.52 : 0.48);

    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      // Fast punch pitch drop over ~35ms + 3ms initial attack
      const pitchEnv = 1 + 1.7 * Math.exp(-t / 0.011);
      const freq = baseHz * pitchEnv;
      phase += (2 * Math.PI * freq) / sr;
      const attack = Math.min(1, t / 0.0025);
      const amp = attack * Math.exp(-t / tau);
      const fund = Math.sin(phase);
      const harm2 = 0.16 * Math.sin(phase * 2 + 0.25);
      const click = t < 0.015 ? 0.28 * Math.exp(-t / 0.003) * Math.sin(phase * 3.1) : 0;
      let s = (fund + harm2 + click) * amp;
      if (kind === '808_dist') {
        s = Math.tanh(s * satAmt + 0.12 * s * s * Math.sign(s)) + 0.32 * fund * amp;
      } else {
        s = Math.tanh(s * satAmt) + 0.22 * fund * amp;
      }
      buf[i] = s;
    }
    applyFadeOut(buf, sr, 0.015);
    return {
      buffer: writeWav24(buf, null, sr),
      durationSec: Math.round(dur * 100) / 100,
      sampleRate: sr,
      channels: 1,
      pitchHz: Math.round(baseHz * 100) / 100,
      fileName: `FLAI_${kind}_${safeSlug}_${opts.seed ?? 2026}.wav`,
    };
  }

  if (kind === 'cowbell') {
    const baseHz = clamp(parseNoteToHz(opts.note ?? 'C5', 5), 220, 1400);
    const ratio = baseHz / 523.25;
    const f1 = 540 * ratio;
    const f2 = 800 * ratio;
    const dur = clamp(opts.decay ?? 0.42, 0.15, 1.4);
    const len = Math.round(dur * sr);
    const raw = new Float64Array(len);
    let p1 = 0, p2 = 0;

    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      p1 += f1 / sr;
      p2 += f2 / sr;
      const sq1 = (p1 % 1) < 0.5 ? 1 : -1;
      const sq2 = (p2 % 1) < 0.5 ? 1 : -1;
      // Dual-stage cowbell envelope (sharp metallic ping + decaying tail)
      const env = 0.65 * Math.exp(-t / 0.025) + 0.45 * Math.exp(-t / (dur * 0.42));
      const att = Math.min(1, t / 0.0012);
      raw[i] = (sq1 * 0.55 + sq2 * 0.55) * env * att;
    }
    const bp = runBiquad(raw, makeBandpass(1050 * Math.sqrt(ratio), 2.1, sr));
    for (let i = 0; i < len; i += 1) {
      bp[i] = Math.tanh((bp[i]! * 1.4 + raw[i]! * 0.22) * (1 + drive * 2.0));
    }
    applyFadeOut(bp, sr, 0.01);
    return {
      buffer: writeWav24(bp, null, sr),
      durationSec: Math.round(dur * 100) / 100,
      sampleRate: sr,
      channels: 1,
      pitchHz: Math.round(baseHz * 100) / 100,
      fileName: `FLAI_cowbell_${safeSlug}_${opts.seed ?? 2026}.wav`,
    };
  }

  if (kind === 'kick') {
    const dur = clamp(opts.decay ?? 0.34, 0.15, 0.9);
    const len = Math.round(dur * sr);
    const buf = new Float64Array(len);
    const clickRaw = new Float64Array(len);
    let phase = 0;

    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      const freq = 46 + (185 - 46) * Math.exp(-t / 0.014);
      phase += (2 * Math.PI * freq) / sr;
      const amp = Math.min(1, t / 0.001) * Math.exp(-t / (dur * 0.36));
      buf[i] = Math.sin(phase) * amp;
      clickRaw[i] = t < 0.012 ? (rng() * 2 - 1) * Math.exp(-t / 0.0025) : 0;
    }
    const clickHp = runBiquad(clickRaw, makeHighpass(1600, 0.8, sr));
    for (let i = 0; i < len; i += 1) {
      buf[i] = Math.tanh((buf[i]! + clickHp[i]! * 0.55) * (1.4 + drive * 2.2));
    }
    applyFadeOut(buf, sr, 0.008);
    return {
      buffer: writeWav24(buf, null, sr),
      durationSec: Math.round(dur * 100) / 100,
      sampleRate: sr,
      channels: 1,
      fileName: `FLAI_kick_${opts.seed ?? 2026}.wav`,
    };
  }

  if (kind === 'snare') {
    const dur = clamp(opts.decay ?? 0.24, 0.1, 0.8);
    const len = Math.round(dur * sr);
    const noiseRaw = new Float64Array(len);
    const tone = new Float64Array(len);
    let phase = 0;
    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      const freq = 155 + 55 * Math.exp(-t / 0.018);
      phase += (2 * Math.PI * freq) / sr;
      tone[i] = Math.sin(phase) * Math.exp(-t / 0.045) * 0.7;
      noiseRaw[i] = (rng() * 2 - 1) * Math.exp(-t / (dur * 0.34));
    }
    const noiseHp = runBiquad(noiseRaw, makeHighpass(950, 0.75, sr));
    const buf = new Float64Array(len);
    for (let i = 0; i < len; i += 1) {
      buf[i] = Math.tanh((tone[i]! + noiseHp[i]! * 0.85) * (1.2 + drive * 1.5));
    }
    applyFadeOut(buf, sr, 0.008);
    return {
      buffer: writeWav24(buf, null, sr),
      durationSec: Math.round(dur * 100) / 100,
      sampleRate: sr,
      channels: 1,
      fileName: `FLAI_snare_${opts.seed ?? 2026}.wav`,
    };
  }

  if (kind === 'clap') {
    const dur = clamp(opts.decay ?? 0.28, 0.12, 0.9);
    const len = Math.round(dur * sr);
    const rawL = new Float64Array(len);
    const rawR = new Float64Array(len);
    const burstTimes = [0, 0.01, 0.021, 0.032];
    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      let env = 0;
      for (const bt of burstTimes) {
        if (t >= bt) env += Math.exp(-(t - bt) / 0.0045) * 0.65;
      }
      if (t >= 0.032) env += Math.exp(-(t - 0.032) / (dur * 0.32)) * 0.85;
      rawL[i] = (rng() * 2 - 1) * env;
      rawR[i] = (rng() * 2 - 1) * env;
    }
    const left = runBiquad(rawL, makeBandpass(1350, 1.0, sr));
    const right = runBiquad(rawR, makeBandpass(1420, 1.0, sr));
    for (let i = 0; i < len; i += 1) {
      left[i] = Math.tanh(left[i]! * 1.6);
      right[i] = Math.tanh(right[i]! * 1.6);
    }
    applyFadeOut(left, sr, 0.01);
    applyFadeOut(right, sr, 0.01);
    return {
      buffer: writeWav24(left, right, sr),
      durationSec: Math.round(dur * 100) / 100,
      sampleRate: sr,
      channels: 2,
      fileName: `FLAI_clap_${opts.seed ?? 2026}.wav`,
    };
  }

  if (kind === 'hihat' || kind === 'hihat_open') {
    const dur = clamp(opts.decay ?? (kind === 'hihat_open' ? 0.36 : 0.085), 0.04, 1.2);
    const len = Math.round(dur * sr);
    const raw = new Float64Array(len);
    const ratios = [310, 463, 598, 742, 913, 1187];
    const phases = ratios.map(() => rng());
    const tau = kind === 'hihat_open' ? dur * 0.4 : dur * 0.32;
    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      let metallic = 0;
      for (let p = 0; p < ratios.length; p += 1) {
        phases[p]! += ratios[p]! / sr;
        metallic += ((phases[p]! % 1) < 0.5 ? 1 : -1) * 0.25;
      }
      const noise = (rng() * 2 - 1) * 0.55;
      const env = Math.min(1, t / 0.0008) * Math.exp(-t / tau);
      raw[i] = (metallic + noise) * env;
    }
    const hp1 = runBiquad(raw, makeHighpass(6200, 0.75, sr));
    const hp2 = runBiquad(hp1, makeHighpass(6800, 0.75, sr));
    applyFadeOut(hp2, sr, 0.005);
    return {
      buffer: writeWav24(hp2, null, sr),
      durationSec: Math.round(dur * 100) / 100,
      sampleRate: sr,
      channels: 1,
      fileName: `FLAI_${kind}_${opts.seed ?? 2026}.wav`,
    };
  }

  if (kind === 'sub_drop') {
    const baseHz = clamp(parseNoteToHz(opts.note ?? 'C1', 1), 28, 75);
    const dur = clamp(opts.decay ?? 1.8, 0.6, 4.0);
    const len = Math.round(dur * sr);
    const buf = new Float64Array(len);
    let phase = 0;
    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      const u = t / dur;
      const freq = Math.max(26, baseHz * 1.9 * Math.exp(-u * 1.35));
      phase += (2 * Math.PI * freq) / sr;
      const amp = Math.min(1, t / 0.004) * Math.exp(-u * 2.2);
      buf[i] = Math.tanh(Math.sin(phase) * amp * (1.5 + drive * 2.5));
    }
    applyFadeOut(buf, sr, 0.02);
    return {
      buffer: writeWav24(buf, null, sr),
      durationSec: Math.round(dur * 100) / 100,
      sampleRate: sr,
      channels: 1,
      pitchHz: Math.round(baseHz * 100) / 100,
      fileName: `FLAI_subdrop_${safeSlug}_${opts.seed ?? 2026}.wav`,
    };
  }

  if (kind === 'fx_impact') {
    const dur = clamp(opts.decay ?? 1.5, 0.5, 3.5);
    const len = Math.round(dur * sr);
    const left = new Float64Array(len);
    const right = new Float64Array(len);
    const noiseL = new Float64Array(len);
    const noiseR = new Float64Array(len);
    let phase = 0;
    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      const freq = 82 * Math.exp(-t / 0.25) + 32;
      phase += (2 * Math.PI * freq) / sr;
      const sub = Math.sin(phase) * Math.exp(-t / 0.42);
      const tailEnv = Math.exp(-t / (dur * 0.45));
      noiseL[i] = (rng() * 2 - 1) * tailEnv;
      noiseR[i] = (rng() * 2 - 1) * tailEnv;
      left[i] = sub;
      right[i] = sub;
    }
    const airL = runBiquad(noiseL, makeBandpass(2800, 0.9, sr));
    const airR = runBiquad(noiseR, makeBandpass(3100, 0.9, sr));
    for (let i = 0; i < len; i += 1) {
      left[i] = Math.tanh(left[i]! * 0.9 + airL[i]! * 0.85);
      right[i] = Math.tanh(right[i]! * 0.9 + airR[i]! * 0.85);
    }
    applyFadeOut(left, sr, 0.02);
    applyFadeOut(right, sr, 0.02);
    return {
      buffer: writeWav24(left, right, sr),
      durationSec: Math.round(dur * 100) / 100,
      sampleRate: sr,
      channels: 2,
      fileName: `FLAI_impact_${opts.seed ?? 2026}.wav`,
    };
  }

  // 'riser': stereo noise + detuned saw sweep synced to bars & BPM
  const bars = clamp(opts.bars ?? 4, 1, 8);
  const dur = clamp((bars * 4 * 60) / bpm, 1.0, 12.0);
  const len = Math.round(dur * sr);
  const left = new Float64Array(len);
  const right = new Float64Array(len);
  let saw1 = 0, saw2 = 0;
  // Simple time-varying state-variable bandpass for noise sweep
  let lpL = 0, bpL = 0, lpR = 0, bpR = 0;

  for (let i = 0; i < len; i += 1) {
    const t = i / sr;
    const u = t / dur;
    const curve = u * u;
    const centerHz = 240 * Math.pow(34, curve); // ~240 Hz -> ~8160 Hz
    const f = Math.min(0.85, 2 * Math.sin((Math.PI * centerHz) / sr));
    const q = 0.45; // damping

    const nL = rng() * 2 - 1;
    const nR = rng() * 2 - 1;
    lpL += f * bpL;
    const hpL = nL - lpL - q * bpL;
    bpL += f * hpL;

    lpR += f * bpR;
    const hpR = nR - lpR - q * bpR;
    bpR += f * hpR;

    const sawHz = 110 * Math.pow(8, curve);
    saw1 = (saw1 + sawHz / sr) % 1;
    saw2 = (saw2 + (sawHz * 1.009) / sr) % 1;
    const sawSig = ((saw1 * 2 - 1) + (saw2 * 2 - 1)) * 0.22;

    const gate = 1 - 0.18 * (0.5 - 0.5 * Math.cos(2 * Math.PI * (bpm / 60) * 2 * t));
    const amp = Math.pow(u, 1.35) * gate * Math.min(1, t / 0.05);
    left[i] = Math.tanh((bpL * 0.75 + sawSig) * amp * 1.3);
    right[i] = Math.tanh((bpR * 0.75 + sawSig * 0.9) * amp * 1.3);
  }
  applyFadeOut(left, sr, 0.012);
  applyFadeOut(right, sr, 0.012);
  return {
    buffer: writeWav24(left, right, sr),
    durationSec: Math.round(dur * 100) / 100,
    sampleRate: sr,
    channels: 2,
    fileName: `FLAI_riser_${bars}bar_${Math.round(bpm)}bpm_${opts.seed ?? 2026}.wav`,
  };
}

export async function renderOneShotToDisk(
  opts: SynthOneShotOptions,
  outDir: string,
): Promise<{ path: string; fileName: string; durationSec: number; pitchHz?: number }> {
  const synth = synthesizeOneShotWav(opts);
  await mkdir(outDir, { recursive: true });
  const filePath = join(outDir, synth.fileName);
  await writeFile(filePath, synth.buffer);
  return {
    path: filePath,
    fileName: synth.fileName,
    durationSec: synth.durationSec,
    ...(synth.pitchHz !== undefined ? { pitchHz: synth.pitchHz } : {}),
  };
}
