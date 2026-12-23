// Minimal MP4 sample index for one video track: plain (stbl) and fragmented (moof/trun) files.
// Only box headers, moov and moof are read; mdat is never loaded.
import { ByteSource } from '../io';

export interface VideoIndex {
  codec: string;
  /** hvcC / avcC payload for VideoDecoderConfig.description */
  description: Uint8Array;
  width: number;
  height: number;
  timescale: number;
  count: number;
  offset: Float64Array;
  size: Uint32Array;
  /** decode time in seconds */
  dts: Float64Array;
  /** presentation time in seconds */
  pts: Float64Array;
  key: Uint8Array;
  /** true when presentation order differs from decode order (B-frames) */
  reordered: boolean;
  /** the whole stsd box as found in the file, copied verbatim when a range is written to a new file */
  stsd: Uint8Array;
}

const u32 = (d: DataView, o: number) => d.getUint32(o, false);
const u64 = (d: DataView, o: number) => Number(d.getBigUint64(o, false));
const fourcc = (d: DataView, o: number) => String.fromCharCode(d.getUint8(o), d.getUint8(o + 1), d.getUint8(o + 2), d.getUint8(o + 3));

interface Box { type: string; start: number; body: number; end: number }

function* boxes(d: DataView, from: number, to: number): Generator<Box> {
  let o = from;
  while (o + 8 <= to) {
    let size = u32(d, o);
    const type = fourcc(d, o + 4);
    let body = o + 8;
    if (size === 1) { size = u64(d, o + 8); body = o + 16; }
    else if (size === 0) size = to - o;
    if (size < 8 || o + size > to) return;
    yield { type, start: o, body, end: o + size };
    o += size;
  }
}
function find(d: DataView, from: number, to: number, type: string): Box | null {
  for (const b of boxes(d, from, to)) if (b.type === type) return b;
  return null;
}

/** RFC 6381 codec string from an hvcC payload. */
export function hevcCodecString(sample: string, c: Uint8Array): string {
  const b1 = c[1];
  const space = ['', 'A', 'B', 'C'][b1 >> 6];
  const tier = b1 & 0x20 ? 'H' : 'L';
  const profile = b1 & 0x1f;
  const compat = ((c[2] << 24) | (c[3] << 16) | (c[4] << 8) | c[5]) >>> 0;
  let rev = 0;
  for (let i = 0; i < 32; i++) if (compat & (1 << i)) rev |= 1 << (31 - i);
  const cons: string[] = [];
  let last = -1;
  for (let i = 0; i < 6; i++) if (c[6 + i]) last = i;
  for (let i = 0; i <= last; i++) cons.push(c[6 + i].toString(16).toUpperCase());
  const s = `${sample}.${space}${profile}.${(rev >>> 0).toString(16).toUpperCase()}.${tier}${c[12]}`;
  return cons.length ? `${s}.${cons.join('.')}` : s;
}

interface Track {
  timescale: number; codec: string; description: Uint8Array; width: number; height: number;
  trackId: number; defDuration: number; defSize: number; defFlags: number; stsd: Uint8Array;
}

function parseMoov(d: DataView, moov: Box, plain: { off: number[]; size: number[]; dts: number[]; cto: number[]; key: number[] }): Track | null {
  const mvex = find(d, moov.body, moov.end, 'mvex');
  for (const trak of boxes(d, moov.body, moov.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = find(d, trak.body, trak.end, 'mdia');
    if (!mdia) continue;
    const hdlr = find(d, mdia.body, mdia.end, 'hdlr');
    if (!hdlr || fourcc(d, hdlr.body + 8) !== 'vide') continue;
    const tkhd = find(d, trak.body, trak.end, 'tkhd')!;
    const trackId = d.getUint8(tkhd.body) === 1 ? u32(d, tkhd.body + 20) : u32(d, tkhd.body + 12);
    const mdhd = find(d, mdia.body, mdia.end, 'mdhd')!;
    const timescale = d.getUint8(mdhd.body) === 1 ? u32(d, mdhd.body + 20) : u32(d, mdhd.body + 12);
    const minf = find(d, mdia.body, mdia.end, 'minf')!;
    const stbl = find(d, minf.body, minf.end, 'stbl')!;
    const stsd = find(d, stbl.body, stbl.end, 'stsd')!;
    const entry = boxes(d, stsd.body + 8, stsd.end).next().value as Box | undefined;
    if (!entry) continue;
    const width = d.getUint16(entry.body + 24, false), height = d.getUint16(entry.body + 26, false);
    let codec = entry.type, description = new Uint8Array(0);
    for (const b of boxes(d, entry.body + 78, entry.end)) {
      const payload = new Uint8Array(d.buffer, d.byteOffset + b.body, b.end - b.body).slice();
      if (b.type === 'hvcC') { description = payload; codec = hevcCodecString(entry.type, payload); }
      else if (b.type === 'avcC') {
        description = payload;
        codec = `${entry.type}.${[payload[1], payload[2], payload[3]].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      }
    }
    const t: Track = { timescale, codec, description, width, height, trackId, defDuration: 0, defSize: 0, defFlags: 0,
      stsd: new Uint8Array(d.buffer, d.byteOffset + stsd.start, stsd.end - stsd.start).slice() };
    if (mvex) for (const trex of boxes(d, mvex.body, mvex.end)) {
      if (trex.type === 'trex' && u32(d, trex.body + 4) === trackId) {
        t.defDuration = u32(d, trex.body + 12); t.defSize = u32(d, trex.body + 16); t.defFlags = u32(d, trex.body + 20);
      }
    }
    // plain sample tables (empty in fragmented files)
    const stsz = find(d, stbl.body, stbl.end, 'stsz');
    const n = stsz ? u32(d, stsz.body + 8) : 0;
    if (stsz && n > 0) {
      const uniform = u32(d, stsz.body + 4);
      for (let i = 0; i < n; i++) plain.size.push(uniform || u32(d, stsz.body + 12 + 4 * i));
      const chunkOff: number[] = [];
      const stco = find(d, stbl.body, stbl.end, 'stco'), co64 = find(d, stbl.body, stbl.end, 'co64');
      if (stco) for (let i = 0, c = u32(d, stco.body + 4); i < c; i++) chunkOff.push(u32(d, stco.body + 8 + 4 * i));
      else if (co64) for (let i = 0, c = u32(d, co64.body + 4); i < c; i++) chunkOff.push(u64(d, co64.body + 8 + 8 * i));
      const stsc = find(d, stbl.body, stbl.end, 'stsc')!;
      const runs: [number, number][] = [];
      for (let i = 0, c = u32(d, stsc.body + 4); i < c; i++) runs.push([u32(d, stsc.body + 8 + 12 * i), u32(d, stsc.body + 12 + 12 * i)]);
      let s = 0;
      for (let ci = 0; ci < chunkOff.length && s < n; ci++) {
        let per = 1;
        for (const [first, cnt] of runs) if (ci + 1 >= first) per = cnt;
        let o = chunkOff[ci];
        for (let k = 0; k < per && s < n; k++, s++) { plain.off.push(o); o += plain.size[s]; }
      }
      const stts = find(d, stbl.body, stbl.end, 'stts')!;
      let t0 = 0;
      for (let i = 0, c = u32(d, stts.body + 4); i < c; i++) {
        const cnt = u32(d, stts.body + 8 + 8 * i), delta = u32(d, stts.body + 12 + 8 * i);
        for (let k = 0; k < cnt; k++) { plain.dts.push(t0); t0 += delta; }
      }
      const ctts = find(d, stbl.body, stbl.end, 'ctts');
      if (ctts) for (let i = 0, c = u32(d, ctts.body + 4); i < c; i++) {
        const cnt = u32(d, ctts.body + 8 + 8 * i), off = d.getInt32(ctts.body + 12 + 8 * i, false);
        for (let k = 0; k < cnt; k++) plain.cto.push(off);
      }
      const stss = find(d, stbl.body, stbl.end, 'stss');
      if (stss) { const set = new Set<number>(); for (let i = 0, c = u32(d, stss.body + 4); i < c; i++) set.add(u32(d, stss.body + 8 + 4 * i) - 1); for (let i = 0; i < n; i++) plain.key.push(set.has(i) ? 1 : 0); }
      else for (let i = 0; i < n; i++) plain.key.push(1);
    }
    return t;
  }
  return null;
}

export async function indexMp4(src: ByteSource): Promise<VideoIndex> {
  const acc = { off: [] as number[], size: [] as number[], dts: [] as number[], cto: [] as number[], key: [] as number[] };
  let track: Track | null = null;
  let pos = 0;
  let fragEnd = 0; // decode time at which the track's last fragment ended, in timescale units
  while (pos + 8 <= src.size) {
    const h = await src.read(pos, 16);
    if (h.length < 8) break;
    const hd = new DataView(h.buffer, h.byteOffset, h.byteLength);
    let size = u32(hd, 0);
    const type = fourcc(hd, 4);
    if (size === 1 && h.length >= 16) size = u64(hd, 8);
    else if (size === 0) size = src.size - pos;
    if (size < 8) break;
    if (pos + size > src.size && (type === 'moov' || type === 'moof')) break; // truncated tail: stop at the last complete box
    if (type === 'moov') {
      const b = await src.read(pos, size);
      const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
      track = parseMoov(d, boxes(d, 0, b.length).next().value as Box, acc);
    } else if (type === 'moof' && track) {
      if (pos + size + 8 > src.size) break; // moof without its mdat
      const b = await src.read(pos, size);
      const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const moof = boxes(d, 0, b.length).next().value as Box;
      for (const traf of boxes(d, moof.body, moof.end)) {
        if (traf.type !== 'traf') continue;
        const tfhd = find(d, traf.body, traf.end, 'tfhd')!;
        const tf = u32(d, tfhd.body) & 0xffffff;
        if (u32(d, tfhd.body + 4) !== track.trackId) continue;
        let o = tfhd.body + 8;
        let base = pos; // default-base-is-moof, also the usual behaviour when no base offset is given
        let dDur = track.defDuration, dSize = track.defSize, dFlags = track.defFlags;
        if (tf & 0x1) { base = u64(d, o); o += 8; }
        if (tf & 0x2) o += 4;
        if (tf & 0x8) { dDur = u32(d, o); o += 4; }
        if (tf & 0x10) { dSize = u32(d, o); o += 4; }
        if (tf & 0x20) { dFlags = u32(d, o); o += 4; }
        const tfdt = find(d, traf.body, traf.end, 'tfdt');
        let t = tfdt ? (d.getUint8(tfdt.body) === 1 ? u64(d, tfdt.body + 4) : u32(d, tfdt.body + 4)) : fragEnd; // no tfdt: the fragment follows the one before it
        let dataEnd = -1;
        for (const trun of boxes(d, traf.body, traf.end)) {
          if (trun.type !== 'trun') continue;
          const fl = u32(d, trun.body) & 0xffffff, ver = d.getUint8(trun.body);
          const n = u32(d, trun.body + 4);
          let q = trun.body + 8;
          let dataOff = dataEnd >= 0 ? dataEnd : base; // a later trun continues where the previous one ended
          if (fl & 0x1) { dataOff = base + d.getInt32(q, false); q += 4; }
          let firstFlags = -1;
          if (fl & 0x4) { firstFlags = u32(d, q); q += 4; }
          for (let i = 0; i < n; i++) {
            let dur = dDur, sz = dSize, sf = i === 0 && firstFlags >= 0 ? firstFlags : dFlags, cto = 0;
            if (fl & 0x100) { dur = u32(d, q); q += 4; }
            if (fl & 0x200) { sz = u32(d, q); q += 4; }
            if (fl & 0x400) { sf = u32(d, q); q += 4; }
            if (fl & 0x800) { cto = ver === 0 ? u32(d, q) : d.getInt32(q, false); q += 4; }
            acc.off.push(dataOff); acc.size.push(sz); acc.dts.push(t); acc.cto.push(cto);
            acc.key.push(sf & 0x10000 ? 0 : 1); // sample_is_non_sync_sample
            dataOff += sz; t += dur; // timing continues across truns of the same traf
          }
          dataEnd = dataOff;
        }
        fragEnd = t;
      }
    }
    pos += size;
  }
  if (!track) throw new Error(`${src.name}: no video track found.`);
  // drop samples whose data lies beyond the end of the file (truncated recording)
  let count = acc.off.length;
  while (count > 0 && acc.off[count - 1] + acc.size[count - 1] > src.size) count--;
  const ts = track.timescale || 1;
  const idx: VideoIndex = {
    codec: track.codec, description: track.description, width: track.width, height: track.height, timescale: ts, count, stsd: track.stsd,
    offset: Float64Array.from(acc.off.slice(0, count)), size: Uint32Array.from(acc.size.slice(0, count)),
    dts: new Float64Array(count), pts: new Float64Array(count), key: Uint8Array.from(acc.key.slice(0, count)), reordered: false,
  };
  for (let i = 0; i < count; i++) {
    idx.dts[i] = acc.dts[i] / ts;
    idx.pts[i] = (acc.dts[i] + (acc.cto[i] ?? 0)) / ts;
    if (i > 0 && idx.pts[i] < idx.pts[i - 1]) idx.reordered = true;
  }
  return idx;
}

/** Index of the last keyframe at or before sample i. */
export function keyframeBefore(idx: VideoIndex, i: number): number {
  let k = Math.max(0, Math.min(i, idx.count - 1));
  while (k > 0 && !idx.key[k]) k--;
  return k;
}
