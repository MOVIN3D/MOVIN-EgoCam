// Export of an aligned pair: both takes cut to their common part and written again in their own formats,
// so the result opens in this viewer like any other take. Video is copied without re-encoding; because a
// cut can only start at a keyframe, a video file may begin a few frames before the take proper. The index
// files (slots.idx for TRACIN, frame_map.csv for EGO) say which frames belong to the take.
import { GloveTake } from '../glove/take';
import { EgoTake } from '../ego/take';
import { ByteSource } from '../io';
import { VideoIndex, keyframeBefore } from '../media/mp4';
import { ChunkEntry, NO_VIDEO, OFFLINE_MOTION, RawRecord, Slots, TracinTake, offlineMark } from '../tracin/take';
import { DirSink, copyMp4Range, zstdRawFrame } from './write';

export interface PairRange {
  /** inclusive TRACIN slot range */
  slot: [number, number];
  /** inclusive EGO frame range */
  ego: [number, number];
  /** t_T = scale * t_E + offsetSec, in the takes being exported */
  scale: number;
  offsetSec: number;
}

/** What both exported takes carry so that the viewer can re-pair them without asking. */
export interface AlignmentTag {
  schema: 'movin.alignment/1';
  pair: string;
  partner: string;
  /** offset between the two exported takes, t_T = t_E + offsetSec; a fraction of a frame */
  offsetSec: number;
  source: { tracin: string; ego: string; tracinSlots: [number, number]; egoFrames: [number, number] };
  exportedAt: string;
  /**
   * Rows of the exported frame_map.csv (0-based, inclusive ranges) whose capture_seq and host_recv_us were
   * estimated because the camera's frame_map.csv did not list those frames. Absent when there are none.
   */
  egoFrameMapEstimated?: [number, number][];
}

/** Inclusive index ranges of the set flags in flags[from..to], shifted to start at 0. */
function flaggedRanges(flags: Uint8Array | null, from: number, to: number): [number, number][] {
  const out: [number, number][] = [];
  if (!flags) return out;
  for (let i = from; i <= to; i++) {
    if (!flags[i]) continue;
    let j = i;
    while (j + 1 <= to && flags[j + 1]) j++;
    out.push([i - from, j - from]);
    i = j;
  }
  return out;
}

const text = (s: string) => new TextEncoder().encode(s);
async function writeFile(dir: DirSink, name: string, data: Uint8Array) { const f = await dir.file(name); await f.write(data); await f.close(); }

/** Changes an export makes to the motion on the way out (finger polishing). */
export interface MotionEdit {
  /** the motion record to write for a take slot, given the one the take holds */
  payload(slot: number, payload: Uint8Array): Uint8Array;
  /** flags to OR into the slot's entry of slots.idx */
  flags(slot: number): number;
  /** added to take.json */
  meta: Record<string, unknown>;
}

/**
 * Capture time (ns) of video sample `sample`: the frame time of the slot that shows it. When no slot does, it is
 * worked out from the nearest slot at or after `from` that has a picture and the distance between the two
 * samples in the video. 0n when the take cannot say.
 */
export function captureTimeOfSample(S: Slots, index: VideoIndex, sample: number, from: number): bigint {
  for (let i = Math.min(from, S.count - 1); i >= 0; i--) {
    const v = S.videoFrame[i];
    if (v === NO_VIDEO) continue;
    if (v === sample && S.frameTimeNs[i] !== 0n) return S.frameTimeNs[i];
    if (v < sample) break;
  }
  for (let i = Math.max(0, from); i < S.count; i++) {
    const v = S.videoFrame[i];
    if (v === NO_VIDEO || v >= index.count || v < sample || S.frameTimeNs[i] === 0n) continue;
    return S.frameTimeNs[i] - BigInt(Math.round((index.pts[v] - index.pts[sample]) * 1e9));
  }
  return 0n;
}

/** Returns `videoBase`: the source video sample that became sample 0 of the written video.mp4. */
export async function exportTracin(take: TracinTake, video: { src: ByteSource; index: VideoIndex } | null, range: [number, number], tag: AlignmentTag | null, out: DirSink, onProgress?: (f: number) => void, edit?: MotionEdit): Promise<{ videoBase: number }> {
  const [s0, s1] = range, S = take.slots, n = s1 - s0 + 1;
  const sweep0 = S.sweepId[s0], sweep1 = S.sweepId[s1];

  // video: copy from the keyframe at or before the first kept sample up to the last kept one
  let base = 0, frames = 0, firstSample = -1, lastSample = -1;
  for (let i = s0; i <= s1; i++) { const v = S.videoFrame[i]; if (v !== NO_VIDEO && video && v < video.index.count) { if (firstSample < 0) firstSample = v; lastSample = v; frames++; } }
  if (video && firstSample >= 0) {
    base = keyframeBefore(video.index, firstSample);
    await copyMp4Range(video.src, video.index, base, lastSample, await out.file('video.mp4'));
  }
  onProgress?.(0.5);

  // slots.idx: the kept entries, video sample numbers shifted to the new file
  const slots = new Uint8Array(16 + 36 * n);
  slots.set([0x4c, 0x53, 0x4c, 0x54, 1, 0, 36, 0]);
  const dv = new DataView(slots.buffer);
  let motionFrames = 0, imageFrames = 0;
  for (let k = 0; k < n; k++) {
    const i = s0 + k, o = 16 + 36 * k;
    const v = S.videoFrame[i], has = v !== NO_VIDEO && !!video && v < video.index.count;
    dv.setBigUint64(o, BigInt(S.sweepId[i]), true);
    dv.setBigInt64(o + 8, S.frameTimeNs[i], true);
    dv.setUint32(o + 16, S.rxMs[i], true);
    dv.setUint32(o + 20, has ? v - base : NO_VIDEO, true);
    dv.setInt32(o + 24, S.targetTrackId[i], true);
    dv.setUint32(o + 28, take.meta?.capture?.epoch ?? 0, true);
    dv.setUint16(o + 32, S.flags[i] | (edit ? edit.flags(i) : 0), true);
    dv.setUint8(o + 34, S.sub[i]);
    dv.setUint8(o + 35, has ? S.presence[i] : S.presence[i] & ~1);
    if (has) imageFrames++;
    if (take.hasPose(i)) motionFrames++;
  }
  await writeFile(out, 'slots.idx', slots);

  // record files: keep the records of the kept slots (motion) and of the sweeps they belong to (points, overlay)
  const names = ['points.bin.zst', 'motion.bin.zst', 'overlay.bin.zst'];
  const sinks = await Promise.all(names.map((nm) => out.file(nm)));
  // the offline motion goes along, cut the same way: its record frames stay where chunks.idx says the motion's are
  const offSink = take.offline ? await out.file(OFFLINE_MOTION) : null;
  const pack = (recs: RawRecord[], payloadOf: (r: RawRecord) => Uint8Array) => {
    const raw = new Uint8Array(recs.reduce((s, r) => s + 20 + r.payload.length, 0));
    const rv = new DataView(raw.buffer);
    let o = 0;
    for (const r of recs) {
      rv.setBigUint64(o, BigInt(r.sweepId), true); rv.setUint32(o + 8, r.epoch, true); rv.setUint8(o + 12, r.sub); rv.setUint32(o + 16, r.payload.length, true);
      raw.set(payloadOf(r), o + 20);
      o += 20 + r.payload.length;
    }
    return raw;
  };
  const offsets = [0, 0, 0], counts = [0, 0, 0];
  const entries: ChunkEntry[] = [];
  const first = S.firstSlotSeq;
  const keep = (r: RawRecord, stream: number) => {
    if (stream === 1) { const i = r.sweepId * 3 + r.sub - first; return i >= s0 && i <= s1; }
    return r.sweepId >= sweep0 && r.sweepId <= sweep1;
  };
  let done = 0;
  for (const c of take.chunks) {
    done++;
    if (c.stream > 2 || c.lastSweepId < sweep0 || c.firstSweepId > sweep1) continue;
    const recs = (await take.chunkRecords(c)).filter((r) => keep(r, c.stream));
    if (!recs.length) continue;
    // an edited motion record keeps its length: only values inside it change
    const raw = pack(recs, (r) => (edit && c.stream === 1 ? edit.payload(r.sweepId * 3 + r.sub - first, r.payload) : r.payload));
    const maxSweep = recs.reduce((m, r) => Math.max(m, r.sweepId), 0);
    const frame = zstdRawFrame(raw);
    await sinks[c.stream].write(frame);
    if (offSink && c.stream === 1) {
      const off = ((await take.offlineRecords(c)) ?? []).filter((r) => keep(r, 1));
      const offRaw = pack(off, (r) => r.payload);
      if (off.length !== recs.length || offRaw.length !== raw.length) throw new Error(`${OFFLINE_MOTION}: its records no longer match motion.bin.zst`);
      await offSink.write(zstdRawFrame(offRaw));
    }
    entries.push({ stream: c.stream, recordCount: recs.length, firstSweepId: recs[0].sweepId, lastSweepId: maxSweep, fileOffset: offsets[c.stream], compressedBytes: frame.length, rawBytes: raw.length });
    offsets[c.stream] += frame.length;
    counts[c.stream] += recs.length;
    onProgress?.(0.5 + 0.5 * (done / take.chunks.length));
  }
  await Promise.all(sinks.map((s) => s.close()));
  if (offSink) {
    if (take.offlineInfo) await offSink.write(offlineMark(take.offlineInfo)); // the mark follows the last record frame
    await offSink.close();
  }
  const chunks = new Uint8Array(16 + 40 * entries.length);
  chunks.set([0x4c, 0x43, 0x48, 0x4b, 1, 0, 40, 0]);
  const cv = new DataView(chunks.buffer);
  entries.forEach((e, k) => {
    const o = 16 + 40 * k;
    cv.setUint8(o, e.stream); cv.setUint32(o + 4, e.recordCount, true);
    cv.setBigUint64(o + 8, BigInt(e.firstSweepId), true); cv.setBigUint64(o + 16, BigInt(e.lastSweepId), true); cv.setBigUint64(o + 24, BigInt(e.fileOffset), true);
    cv.setUint32(o + 32, e.compressedBytes, true); cv.setUint32(o + 36, e.rawBytes, true);
  });
  await writeFile(out, 'chunks.idx', chunks);

  // take.json: same document, with the counts of the cut take and the alignment tag
  const meta = JSON.parse(JSON.stringify(take.meta ?? { format_version: 1 }));
  meta.duration_ms = Math.round((n * 1000) / 60);
  meta.slots = { ...(meta.slots ?? {}), count: n, first_slot_seq: first + s0, last_slot_seq: first + s1, first_sweep_id: sweep0, last_sweep_id: sweep1, motion_frames: motionFrames, image_frames: imageFrames };
  if (meta.video && video && firstSample >= 0) {
    meta.video = { ...meta.video, frames: lastSample - base + 1 };
    // first_capture_time_ns is the capture time of sample 0 of the written file, which is the keyframe at or
    // before the cut (`base`), not the first kept slot. It stays a decimal string: it is above 2^53.
    const t0 = captureTimeOfSample(S, video.index, base, s0);
    if (t0 !== 0n) meta.video.first_capture_time_ns = t0.toString();
  } else if (!video || firstSample < 0) meta.video = null;
  meta.gaps = []; meta.missing = undefined;
  if (meta.files) meta.files = undefined;
  if (tag) meta.movin_alignment = tag; else delete meta.movin_alignment; // a single-take trim is no longer half of a pair
  if (edit) Object.assign(meta, edit.meta);
  await writeFile(out, 'take.json', text(JSON.stringify(meta, null, 2)));
  return { videoBase: base };
}

/** Returns the frame_map.csv rows written, one per take frame f0..f1. */
export async function exportEgo(take: EgoTake, files: Map<string, File>, range: [number, number], tag: AlignmentTag | null, out: DirSink, onProgress?: (f: number) => void): Promise<{ segment: number; frameInSegment: number; captureSeq: number }[]> {
  const [f0, f1] = range;
  const segs = take.segments;
  const loc = (g: number) => { let k = segs.length - 1; while (k > 0 && segs[k].first > g) k--; return { k, local: g - segs[k].first }; };
  const g0 = take.sampleOf(f0), g1 = take.sampleOf(f1);
  const a = loc(g0), b = loc(g1);
  // per output segment: which source segment, the first and last copied sample
  const plan: { src: number; from: number; to: number }[] = [];
  for (let k = a.k; k <= b.k; k++) {
    const from = k === a.k ? keyframeBefore(segs[k].index, a.local) : 0;
    const to = k === b.k ? b.local : segs[k].index.count - 1;
    plan.push({ src: k, from, to });
  }
  const outNames: string[] = [];
  for (let p = 0; p < plan.length; p++) {
    const { src, from, to } = plan[p];
    const name = `video_live_${String(p).padStart(4, '0')}.mp4`;
    outNames.push(name);
    await copyMp4Range(segs[src].src, segs[src].index, from, to, await out.file(name));
    onProgress?.((p + 1) / plan.length);
  }
  // frame_map.csv: one row per frame of the take; frames a file holds before the take are simply not listed
  const rows = ['segment,frame_in_segment,capture_seq,host_recv_us'];
  const written: { segment: number; frameInSegment: number; captureSeq: number }[] = [];
  for (let f = f0; f <= f1; f++) {
    const { k, local } = loc(take.sampleOf(f));
    const p = k - a.k;
    const seq = take.captureSeq ? take.captureSeq[f] : f - f0 + 1;
    const recv = take.hostRecvUs ? take.hostRecvUs[f] : Math.round(take.time[f] * 1e6);
    rows.push(`${p},${local - plan[p].from},${seq},${Math.round(recv)}`);
    written.push({ segment: p, frameInSegment: local - plan[p].from, captureSeq: seq });
  }
  await writeFile(out, 'frame_map.csv', text(rows.join('\n') + '\n'));

  const n = f1 - f0 + 1;
  const meta = JSON.parse(JSON.stringify(take.metadata ?? {}));
  meta.frame_count = n; meta.received_frames = n; meta.written_frames = n;
  meta.duration_s = +(take.time[f1] - take.time[f0] + take.period).toFixed(3);
  meta.capture_span_s = +(take.time[f1] - take.time[f0]).toFixed(3);
  if (meta.live_encode) meta.live_encode = { ...meta.live_encode, segments: outNames.map((file, p) => ({ file, frames: plan[p].to - plan[p].from + 1 })), segment_count: outNames.length, frame_map_rows: n };
  if (tag) meta.movin_alignment = tag; else delete meta.movin_alignment; // a single-take trim is no longer half of a pair
  await writeFile(out, 'metadata.json', text(JSON.stringify(meta, null, 2)));
  if (take.encodeGaps) {
    const g = JSON.parse(JSON.stringify(take.encodeGaps));
    g.frames_offered = n; g.frames_encoded = n; g.frame_map_rows = n;
    g.segments = outNames.map((file, p) => ({ file, frames: plan[p].to - plan[p].from + 1 }));
    await writeFile(out, 'encode_gaps.json', text(JSON.stringify(g, null, 2)));
  }
  // everything else that is small and describes the device, not the frames, is copied as it is
  for (const name of ['calibration.json', 'diagnostics.json', 'take_context.json', 'card_verify.json']) {
    const f = files.get(name);
    if (f) await writeFile(out, name, new Uint8Array(await f.arrayBuffer()));
  }
  // Glove streams are timed by the host clock, as the rows of frame_map.csv are, so they stay in step with
  // the pictures when copied whole. Packets outside the part exported are still in them.
  for (const name of GloveTake.fileNames(files)) await writeFile(out, name, new Uint8Array(await files.get(name)!.arrayBuffer()));
  return written;
}

/**
 * sync.csv: the pair on a 30 Hz grid. One row per two TRACIN slots: row k is slot 2k (and covers 2k + 1),
 * and holds the EGO frame nearest to that slot's time. Read row by row, the pattern is exact: 2 slots and
 * 1 EGO frame per row, a lidar sweep every 1.5 rows. The EGO camera runs a little faster than 30 fps
 * (about 30.05), so every ~20 s one EGO frame is nearest to no row and is left out of the table (it stays
 * in the video); a frame the camera dropped shows as the same EGO frame on two rows. dt_ms is the EGO
 * frame time minus the slot time and never grows: it stays within half an EGO frame.
 * `frames` are the exported EGO frames with their time on the exported TRACIN axis (slot k at k / 60 s).
 * Written into both folders so that each is complete on its own.
 */
export function syncCsv(frames: { segment: number; frameInSegment: number; captureSeq: number; t: number }[], take: TracinTake, s0: number, s1: number, videoBase: number, hasVideo: boolean): string {
  const S = take.slots, n = s1 - s0 + 1, PT = 1 / 60;
  const out = ['row,slot,ego_frame,segment,frame_in_segment,capture_seq,ego_t_s,dt_ms,has_pose,tracin_video_frame'];
  let j = 0;
  for (let k = 0; 2 * k < n; k++) {
    const slot = 2 * k, ts = slot * PT;
    while (j + 1 < frames.length && Math.abs(frames[j + 1].t - ts) <= Math.abs(frames[j].t - ts)) j++;
    const f = frames[j], i = s0 + slot, v = S.videoFrame[i];
    const vf = hasVideo && v !== NO_VIDEO && v >= videoBase ? String(v - videoBase) : '';
    out.push(`${k},${slot},${j},${f.segment},${f.frameInSegment},${f.captureSeq},${f.t.toFixed(6)},${((f.t - ts) * 1000).toFixed(3)},${take.hasPose(i) ? 1 : 0},${vf}`);
  }
  return out.join('\n') + '\n';
}
export async function writeText(dir: DirSink, name: string, s: string) { await writeFile(dir, name, text(s)); }

/**
 * Export of an aligned pair: both takes cut to [slot] / [egoFrames] (the common part, or In/Out inside it),
 * written as `<tracin>_aligned` and `<ego>_aligned` in their own formats, each with the alignment tag and
 * sync.csv. `link` maps EGO take time to TRACIN take time: t_T = scale * t_E + offsetSec.
 */
export async function exportAlignedPair(o: {
  tracin: TracinTake; video: { src: ByteSource; index: VideoIndex } | null;
  ego: EgoTake; egoFiles: Map<string, File>;
  link: { scale: number; offsetSec: number };
  slot: [number, number]; egoFrames: [number, number];
  out: DirSink; onProgress?: (m: string) => void;
}): Promise<[string, string]> {
  const T = o.tracin, E = o.ego, PT = 1 / 60, { slot, egoFrames } = o;
  // a pair exported before keeps one suffix when it is exported again
  const base = (n: string) => n.replace(/(_aligned|_trim)+$/i, '');
  const tName = `${base(T.name)}_aligned`, eName = `${base(E.name)}_aligned`;
  const egoOnT = (f: number) => o.link.scale * E.time[f] + o.link.offsetSec;
  // offset between the exported takes: both start at their first kept frame
  const offsetSec = egoOnT(egoFrames[0]) - slot[0] * PT;
  // frames the camera's frame_map.csv did not list: their rows are estimates, and the tag says which
  const estimated = flaggedRanges(E.estimated, egoFrames[0], egoFrames[1]);
  const tag = (partner: string): AlignmentTag => ({ schema: 'movin.alignment/1', pair: `${T.name}|${E.name}|${slot[0]}|${egoFrames[0]}`, partner, offsetSec: +offsetSec.toFixed(6),
    source: { tracin: T.name, ego: E.name, tracinSlots: slot, egoFrames }, exportedAt: new Date().toISOString(),
    ...(estimated.length ? { egoFrameMapEstimated: estimated } : {}) });
  const tDir = await o.out.dir(tName), eDir = await o.out.dir(eName);
  const { videoBase } = await exportTracin(T, o.video, slot, tag(eName), tDir, (f) => o.onProgress?.(`TRACIN ${(f * 100).toFixed(0)}%`));
  const rows = await exportEgo(E, o.egoFiles, egoFrames, tag(tName), eDir, (f) => o.onProgress?.(`EGO ${(f * 100).toFixed(0)}%`));
  // which EGO frame goes with which TRACIN slot, so that a reader needs no time model of its own
  const sync = syncCsv(rows.map((r, k) => ({ ...r, t: egoOnT(egoFrames[0] + k) - slot[0] * PT })), T, slot[0], slot[1], videoBase, !!o.video);
  await writeText(tDir, 'sync.csv', sync);
  await writeText(eDir, 'sync.csv', sync);
  return [tName, eName];
}

/**
 * The part of an aligned pair that is kept.
 *
 * Every frame stands for the time until the next one: TRACIN slot s for [s/60, (s+1)/60), EGO frame f for
 * [t_f, t_f + period) on the TRACIN axis (t_f = scale * egoTime[f] + offsetSec).
 * 1. The EGO frames that lie inside the TRACIN take (or inside In..Out), to within half a slot, and the slots
 *    that cover the same span.
 * 2. Then the start moves to the first slot that begins a lidar sweep (sub 0) and has an EGO frame on it (within
 *    half a slot), and the length becomes a whole number of 6-slot cycles. So the part starts and ends with all
 *    three streams together: camera every slot, lidar every 3, EGO every 2 (`bxxbxx` / `cxcxcx`).
 * `cut` is [In, Out] in slot start times (Out's slot is kept); null for the whole take. `slotSub` is the sub
 * (0..2) of every slot; without it step 2 is skipped.
 */
export function pairRange(o: { slotCount: number; slotSub?: ArrayLike<number>; egoTime: ArrayLike<number>; egoPeriod: number; link: { scale: number; offsetSec: number }; cut?: [number, number] | null }): { slot: [number, number]; ego: [number, number] } | null {
  const PT = 1 / 60, h = PT / 2, n = o.slotCount, m = o.egoTime.length;
  const on = (f: number) => o.link.scale * o.egoTime[f] + o.link.offsetSec;
  const pe = o.link.scale * o.egoPeriod;
  let lo = 0, hi = n * PT;
  if (o.cut) { lo = Math.max(lo, o.cut[0]); hi = Math.min(hi, o.cut[1] + PT); }
  let e0 = 0, e1 = m - 1;
  while (e0 < m && on(e0) < lo - h) e0++;
  while (e1 >= e0 && on(e1) + pe > hi + h) e1--;
  if (e1 < e0) return null;
  let s0 = Math.max(0, Math.round(on(e0) / PT)), s1 = Math.min(n - 1, Math.round((on(e1) + pe) / PT) - 1);
  if (s1 <= s0) return null;
  if (!o.slotSub) return { slot: [s0, s1], ego: [e0, e1] };
  // nearest EGO frame to a time, searched forward from `from`
  const nearest = (t: number, from: number) => { let f = from; while (f + 1 <= e1 && Math.abs(on(f + 1) - t) <= Math.abs(on(f) - t)) f++; return f; };
  let f = e0;
  for (;; s0++) {
    if (s0 + 5 > s1) return null; // not even one 6-slot cycle left
    f = nearest(s0 * PT, f);
    if (o.slotSub[s0] === 0 && Math.abs(on(f) - s0 * PT) <= h + 1e-9) break;
  }
  s1 = s0 + 6 * Math.floor((s1 - s0 + 1) / 6) - 1;
  return { slot: [s0, s1], ego: [f, nearest((s1 - 1) * PT, f)] };
}
