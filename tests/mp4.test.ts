import { describe, expect, it } from 'vitest';
import { captureTimeOfSample } from '../src/core/export/exportPair';
import { memorySource } from '../src/core/io';
import { VideoIndex, indexMp4 } from '../src/core/media/mp4';
import { NO_VIDEO, Slots } from '../src/core/tracin/take';

const enc = new TextEncoder();
function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(8 + parts.reduce((s, p) => s + p.length, 0));
  new DataView(out.buffer).setUint32(0, out.length, false);
  out.set(enc.encode(type), 4);
  let o = 8;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const u32s = (...v: number[]) => { const o = new Uint8Array(v.length * 4), d = new DataView(o.buffer); v.forEach((x, i) => d.setUint32(i * 4, x, false)); return o; };
const cat = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };

/** A fragmented file with one video track, timescale 30000. Each fragment is [duration, size] per sample. */
function fragmented(fragments: [number, number][][], tfdt: (k: number) => number | null): Uint8Array {
  const entry = new Uint8Array(78); // visual sample entry without a codec configuration
  new DataView(entry.buffer).setUint16(24, 640, false); new DataView(entry.buffer).setUint16(26, 480, false);
  const moov = box('moov', box('trak',
    box('tkhd', u32s(0, 0, 0, 1, 0, 0)),
    box('mdia', box('mdhd', u32s(0, 0, 0, 30000, 0)), box('hdlr', u32s(0, 0), enc.encode('vide')),
      box('minf', box('stbl', box('stsd', u32s(0, 1), box('hvc1', entry)))))));
  const parts = [moov];
  fragments.forEach((samples, k) => {
    const t = tfdt(k);
    const traf = box('traf', box('tfhd', u32s(0, 1)), ...(t == null ? [] : [box('tfdt', u32s(0, t))]),
      box('trun', u32s(0x300, samples.length, ...samples.flat())));
    parts.push(box('moof', traf), box('mdat', new Uint8Array(4096)));
  });
  return cat(...parts);
}

describe('fragmented MP4', () => {
  const frags: [number, number][][] = [[[1000, 10], [1000, 10], [1000, 10]], [[1000, 10], [1001, 10]], [[1000, 10]]];
  it('a fragment without tfdt starts where the one before it ended', async () => {
    const idx = await indexMp4(memorySource(fragmented(frags, () => null), 'v.mp4'));
    expect(idx.count).toBe(6);
    expect(Array.from(idx.dts, (v) => Math.round(v * 30000))).toEqual([0, 1000, 2000, 3000, 4000, 5001]);
  });
  it('a tfdt wins over that', async () => {
    const idx = await indexMp4(memorySource(fragmented(frags, (k) => [0, 9000, 20000][k]), 'v.mp4'));
    expect(Array.from(idx.dts, (v) => Math.round(v * 30000))).toEqual([0, 1000, 2000, 9000, 10000, 20000]);
  });
});

describe('capture time of the first sample of a cut video', () => {
  // 12 slots, a picture on every second one; slot i was captured at 1e18 + i / 60 s
  const count = 12, T0 = 1_000_000_000_000_000_000n;
  const S = { count, videoFrame: new Uint32Array(count), frameTimeNs: new BigInt64Array(count) } as unknown as Slots;
  for (let i = 0; i < count; i++) { S.videoFrame[i] = i % 2 ? NO_VIDEO : i / 2; S.frameTimeNs[i] = T0 + BigInt(Math.round((i / 60) * 1e9)); }
  const index = { count: 6, pts: Float64Array.from({ length: 6 }, (_, k) => k / 30) } as unknown as VideoIndex;

  it('is the frame time of the slot that shows the keyframe, not of the first kept slot', () => {
    // the cut starts at slot 8 (sample 4) and the keyframe before it is sample 1, shown by slot 2
    expect(captureTimeOfSample(S, index, 1, 8)).toBe(S.frameTimeNs[2]);
    expect(captureTimeOfSample(S, index, 4, 8)).toBe(S.frameTimeNs[8]);
    expect(captureTimeOfSample(S, index, 4, 7)).toBe(S.frameTimeNs[8]); // the cut starts on a slot without a picture
  });
  it('is worked out from the video when no slot shows that sample', () => {
    S.videoFrame[2] = NO_VIDEO;
    const t = captureTimeOfSample(S, index, 1, 8);
    expect(Number(t - S.frameTimeNs[8])).toBeCloseTo(-0.1 * 1e9, -2); // three samples earlier at 30 fps
    S.videoFrame[2] = 1;
  });
});
