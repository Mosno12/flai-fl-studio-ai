import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectKeyAndBpm, parseMidiFile, UploadStore } from '../../apps/agent/src/uploads.ts';

function makeWav(sampleRate = 44100, channels = 1, durationSec = 0.5, freq = 440, amp = 0.5) {
  const samples = Math.floor(sampleRate * durationSec);
  const dataSize = samples * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i += 1) {
    const v = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp * 32767);
    for (let ch = 0; ch < channels; ch += 1) {
      buf.writeInt16LE(v, 44 + (i * channels + ch) * 2);
    }
  }
  return buf;
}

function makeSimpleMidi(bpm = 135) {
  const usPerBeat = Math.round(60_000_000 / bpm);
  const events = Buffer.from([
    // delta 0, Meta Tempo
    0x00, 0xff, 0x51, 0x03, (usPerBeat >> 16) & 0xff, (usPerBeat >> 8) & 0xff, usPerBeat & 0xff,
    // delta 0, Note On C5 (72), vel 100
    0x00, 0x90, 72, 100,
    // delta 96 (0x60), Note Off C5
    0x60, 0x80, 72, 0,
    // delta 0, Note On E5 (76), vel 95
    0x00, 0x90, 76, 95,
    // delta 96, Note Off E5
    0x60, 0x80, 76, 0,
    // delta 0, End of Track
    0x00, 0xff, 0x2f, 0x00,
  ]);
  const header = Buffer.from([
    0x4d, 0x54, 0x68, 0x64, // MThd
    0x00, 0x00, 0x00, 0x06,
    0x00, 0x00, // format 0
    0x00, 0x01, // 1 track
    0x00, 0x60, // 96 TPQN
    0x4d, 0x54, 0x72, 0x6b, // MTrk
    0x00, 0x00, 0x00, events.length,
  ]);
  return Buffer.concat([header, events]);
}

test('parseMidiFile decodes tempo and notes cleanly', () => {
  const parsed = parseMidiFile(makeSimpleMidi(135));
  assert.equal(parsed.bpm, 135);
  assert.equal(parsed.totalNotes, 2);
  assert.equal(parsed.tracks[0]?.notes[0]?.pitch, 72);
  assert.equal(parsed.tracks[0]?.notes[1]?.pitch, 76);
  assert.equal(parsed.tracks[0]?.notes[1]?.start, 1);
});

test('UploadStore saves images, WAV with RMS/Peak analysis, MIDI, and text + mirrors audio to FL Audio folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flai-uploads-'));
  const flAudioDir = join(dir, 'fl-audio');
  mkdirSync(flAudioDir, { recursive: true });
  try {
    const store = new UploadStore(join(dir, 'uploads'), flAudioDir);
    await store.load();

    const wav = await store.save({ name: 'Vocal_Hook_140bpm_Am.wav', mime: 'audio/wav', buffer: makeWav(44100, 2, 0.5) });
    assert.equal(wav.kind, 'audio');
    assert.equal(wav.audio?.sampleRate, 44100);
    assert.equal(wav.audio?.channels, 2);
    assert.equal(wav.audio?.bpmHint, 140);
    assert.equal(wav.audio?.keyHint, 'Am');
    assert.equal(wav.audio?.roleHint, 'vocal');
    assert.ok((wav.audio?.peakDb ?? -96) > -8 && (wav.audio?.peakDb ?? 0) < -4);
    assert.equal(wav.flBrowserPath, 'Audio/FLAI/Vocal_Hook_140bpm_Am.wav');
    assert.equal(existsSync(wav.flPath), true);

    const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const img = await store.save({ name: 'eq-screen.png', mime: 'image/png', buffer: pngHeader });
    assert.equal(img.kind, 'image');
    const dataUrl = await store.readImageDataUrl(img.id);
    assert.ok(dataUrl?.startsWith('data:image/png;base64,'));

    const mid = await store.save({ name: 'arp.mid', mime: 'audio/midi', buffer: makeSimpleMidi(142) });
    assert.equal(mid.kind, 'midi');
    assert.equal(mid.midi?.bpm, 142);
    assert.equal(mid.midi?.totalNotes, 2);

    const txt = await store.save({ name: 'lyrics.txt', mime: 'text/plain', buffer: Buffer.from('Verse 1 lyrics here', 'utf8') });
    assert.equal(txt.kind, 'text');

    const ctx = await store.buildPromptContext([img.id, wav.id, txt.id]);
    assert.equal(ctx.length, 3);
    assert.ok(ctx[0]?.imageDataUrl);
    assert.match(ctx[2]?.textPreview ?? '', /Verse 1/);

    const reloaded = new UploadStore(join(dir, 'uploads'), flAudioDir);
    await reloaded.load();
    assert.equal(reloaded.list().length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('detectKeyAndBpm and UploadStore detect Am and 128 BPM from synthetic pulsed chord WAV', async () => {
  const sampleRate = 22050;
  const durationSec = 6.0;
  const bpm = 128;
  const beatPeriod = 60 / bpm;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const mono = new Float64Array(totalSamples);
  const dataSize = totalSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sampleRate;
    const phaseInBeat = (t % beatPeriod) / beatPeriod;
    const env = Math.exp(-phaseInBeat * 8);
    // A minor chord (A2 + A3 + C4 + E4) with strong beat envelope at 128 BPM
    const sig =
      (0.35 * Math.sin(2 * Math.PI * 110 * t) +
        0.3 * Math.sin(2 * Math.PI * 220 * t) +
        0.2 * Math.sin(2 * Math.PI * 261.63 * t) +
        0.2 * Math.sin(2 * Math.PI * 329.63 * t)) *
      (0.15 + 0.85 * env);
    mono[i] = sig;
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(sig * 0.7 * 32767))), 44 + i * 2);
  }

  const direct = detectKeyAndBpm(mono, sampleRate);
  assert.equal(direct.detectedKey, 'Am');
  assert.ok(direct.detectedBpm !== undefined && Math.abs(direct.detectedBpm - 128) <= 2, `got bpm ${direct.detectedBpm}`);

  const dir = mkdtempSync(join(tmpdir(), 'flai-detect-'));
  try {
    const store = new UploadStore(join(dir, 'uploads'), null);
    await store.load();
    const rec = await store.save({ name: 'unlabeled_take.wav', mime: 'audio/wav', buffer: buf });
    assert.equal(rec.audio?.detectedKey, 'Am');
    assert.equal(rec.audio?.keyHint, 'Am');
    assert.ok((rec.audio?.bpmHint ?? 0) >= 126 && (rec.audio?.bpmHint ?? 0) <= 130);
    assert.match(rec.summary, /тон Am \(авто\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
