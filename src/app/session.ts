// Session state outside React: sources, transport, the pair link and manual alignment (PLAN 3.6).
import { AlignmentRecord, Anchor, PairLink, Pick, Solution, TimeBases, describeOffset, invertedAnchors, parseRecord, solve } from '../core/align/align';
import { EgoTake } from '../core/ego/take';
import { GloveTake } from '../core/glove/take';
import { exportAlignedPair, exportEgo, exportTracin, pairRange } from '../core/export/exportPair';
import { DirSink } from '../core/export/write';
import { StereoRig, rigFromCalibration } from '../core/hands/geometry';
import type { HandModel } from '../core/hands/mediapipe';
import { PolishResult, patchMotionPayload, polishFingers } from '../core/hands/polish';
import { HandTrack, trackTake } from '../core/hands/tracker';
import { FolderFiles, fileSource } from '../core/io';
import { FrameDecoder, TRACIN_COLOR } from '../core/media/decoder';
import { VideoIndex, indexMp4 } from '../core/media/mp4';
import { OFFLINE_MOTION, TracinTake } from '../core/tracin/take';

/**
 * The hand model and its runtime (about 23 MB) are loaded on first use. A build without the Hands panel
 * (VITE_HANDS=0) leaves them out altogether: the import below is then dropped from the bundle.
 */
const loadHandModel: (() => Promise<HandModel>) | null = import.meta.env.VITE_HANDS !== '0'
  ? () => import('../core/hands/mediapipe').then((m) => m.loadMediaPipeHands())
  : null;

export const PT = 1 / 60;
export type Mode = 'linked' | 'split';
export type Focus = 'T' | 'E';

export interface View {
  /** TRACIN slot shown, -1 = outside the take */
  slot: number;
  /** TRACIN video sample for that slot, -1 = the slot has no video frame */
  sample: number;
  /** EGO frame shown, -1 = outside the take */
  egoFrame: number;
}

interface Snapshot { link: PairLink; anchors: Anchor[]; confirmed: boolean; method: AlignmentRecord['method'] }

export class Session {
  tracin: TracinTake | null = null;
  tracinVideo: VideoIndex | null = null;
  tracinDecoder: FrameDecoder | null = null;
  ego: EgoTake | null = null;
  /** glove streams recorded with the EGO take, null when it has none */
  glove: GloveTake | null = null;
  egoDecoder: FrameDecoder | null = null;
  private egoColor: VideoColorSpaceInit | undefined;

  // ---- hands (EGO hand tracking) ----
  /** stereo calibration of the EGO take, null when the take has none */
  rig: StereoRig | null = null;
  /** the wearer's hands per EGO frame, once tracked */
  hands: HandTrack | null = null;
  /** progress of a running hand tracking, null when none runs */
  handsBusy: { done: number; total: number } | null = null;
  private handsStop = false;
  private static handModel: Promise<HandModel> | null = null;
  /** show (3D view, TRACIN overlay) the TRACIN fingers polished with the EGO hands instead of the take's own */
  usePolished = false;
  /** how the two sources are combined: 'blend' (per angle, over time; see core/hands/polish.ts) or 'swap' (EGO replaces TRACIN where it has the hand) */
  polishMode: 'blend' | 'swap' = 'blend';
  private polishCache: { hands: HandTrack; take: TracinTake; scale: number; offsetSec: number; mode: string; result: PolishResult } | null = null;

  link: PairLink = { scale: 1, offsetSec: 0 };
  anchors: Anchor[] = [];
  confirmed = false;
  method: AlignmentRecord['method'] = 'none';
  dirty = false;

  /** session time: TRACIN take seconds when a TRACIN take is open, otherwise EGO take seconds */
  t = 0;
  playing = false;
  rate = 1;
  mode: Mode = 'linked';
  focus: Focus = 'E';
  /** independent positions used in split mode */
  splitSlot = 0;
  splitEgo = 0;

  status = '';
  errors: string[] = [];
  private listeners = new Set<() => void>();
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private raf = 0;
  private lastTick = 0;

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => this.listeners.delete(fn); };
  version = 0;
  getVersion = () => this.version;
  private emit() { if (this.usePolished) this.applyPolish(); this.version++; for (const l of this.listeners) l(); }
  private setStatus(s: string) { this.status = s; this.emit(); }

  // ---- opening ----

  /**
   * Put a pair (or one take) on screen. The new takes are read first and swapped in together at the end, so
   * the pair that was open stays on screen, whole, until the next one is ready: nothing is shown half empty
   * in between. A request that is overtaken by a later one is dropped.
   */
  async openPair(t: { name: string; files: FolderFiles } | null, e: { name: string; files: FolderFiles } | null) {
    const mine = ++this.openRequest;
    const errors: string[] = [];
    let pt: Awaited<ReturnType<Session['readTracin']>> | null = null, pe: Awaited<ReturnType<Session['readEgo']>> | null = null;
    try {
      if (t) pt = await this.readTracin(t.name, t.files, errors, () => mine === this.openRequest);
      if (e && mine === this.openRequest) pe = await this.readEgo(e.name, e.files, errors, () => mine === this.openRequest);
    } catch (err) {
      pt?.decoder?.close(); pe?.decoder?.close();
      if (mine === this.openRequest) this.setStatus('');
      throw err;
    }
    if (mine !== this.openRequest) { pt?.decoder?.close(); pe?.decoder?.close(); return; } // a later request took over
    this.closeTracin(); this.closeEgo();
    this.tracin = pt?.take ?? null; this.tracinFiles = pt?.files ?? null; this.tracinVideo = pt?.video ?? null; this.tracinDecoder = pt?.decoder ?? null;
    this.ego = pe?.take ?? null; this.egoFiles = pe?.files ?? null; this.egoColor = pe?.color; this.rig = pe?.rig ?? null; this.egoDecoder = pe?.decoder ?? null; this.glove = pe?.glove ?? null;
    this.errors = errors;
    this.afterOpen();
  }
  private openRequest = 0;
  /** One take on its own (the other side is closed). */
  openTracin(name: string, files: FolderFiles) { return this.openPair({ name, files }, this.ego && this.egoFiles ? { name: this.ego.name, files: this.egoFiles } : null); }
  openEgo(name: string, files: FolderFiles) { return this.openPair(this.tracin && this.tracinFiles ? { name: this.tracin.name, files: this.tracinFiles } : null, { name, files }); }

  /** Read a TRACIN take without touching what is on screen. */
  private async readTracin(name: string, files: FolderFiles, errors: string[], wanted: () => boolean) {
    const status = (m: string) => { if (wanted()) this.setStatus(m); };
    const need = (n: string) => { const f = files.get(n); return f ? fileSource(f) : undefined; };
    const slots = need('slots.idx'), chunks = need('chunks.idx');
    if (!slots || !chunks) throw new Error('A TRACIN take needs slots.idx and chunks.idx.');
    const take = new TracinTake({ takeJson: need('take.json'), takeStartJson: need('take.start.json'), slots, chunks, motion: need('motion.bin.zst'), motionOffline: need(OFFLINE_MOTION), points: need('points.bin.zst'), overlay: need('overlay.bin.zst') }, name);
    status(`TRACIN ${name}: reading motion`);
    await take.open((f) => status(`TRACIN ${name}: motion ${(f * 100).toFixed(0)}%`));
    let video: Session['tracinVideo'] = null, decoder: FrameDecoder | null = null;
    const file = files.get('video.mp4');
    if (file && file.size > 0) {
      status(`TRACIN ${name}: indexing video`);
      try {
        video = await indexMp4(fileSource(file));
        if (await FrameDecoder.supported(video)) decoder = new FrameDecoder([{ src: fileSource(file), index: video, first: 0 }], TRACIN_COLOR);
        else errors.push(`This PC cannot decode the TRACIN video codec (${video.codec}).`);
      } catch (e) { errors.push(`TRACIN video.mp4: ${(e as Error).message}`); }
    }
    return { take, files, video, decoder };
  }
  /** Read an EGO take without touching what is on screen. */
  private async readEgo(name: string, files: FolderFiles, errors: string[], wanted: () => boolean) {
    const status = (m: string) => { if (wanted()) this.setStatus(m); };
    const take = new EgoTake(name, files);
    status(`EGO ${name}: indexing segments`);
    await take.open((f) => status(`EGO ${name}: segment ${(f * 100).toFixed(0)}%`));
    // metadata.json says the segments are coded full range; the hardware decoder reports limited range
    // unless told otherwise, which washes the picture out. Only the range is overridden.
    const full = take.metadata?.live_encode?.range?.coded === 'full';
    const color: VideoColorSpaceInit | undefined = full ? { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: true } : undefined;
    let decoder: FrameDecoder | null = null;
    if (await FrameDecoder.supported(take.segments[0].index)) decoder = new FrameDecoder(take.segments, color);
    else errors.push(`This PC cannot decode the EGO video codec (${take.segments[0].index.codec}).`);
    // Glove packets carry the host's clock, as frame_map.csv does for the pictures. Without frame_map.csv the
    // start time in metadata.json stands in for it, as in 6thSense's own replay.
    let glove: GloveTake | null = null;
    if (GloveTake.has(files)) {
      const start = Date.parse(take.metadata?.start_time ?? '');
      const epochUs = take.timeBasis === 'frame_map' ? take.hostEpochUs : (start + 1000 * Number(take.metadata?.startup_s ?? 0)) * 1000;
      if (!Number.isFinite(epochUs)) take.warnings.push('Glove files are there, but the take has neither frame_map.csv nor a start time to place them by.');
      else {
        status(`EGO ${name}: reading gloves`);
        const g = new GloveTake();
        await g.open(files, epochUs, (f) => status(`EGO ${name}: gloves ${(f * 100).toFixed(0)}%`));
        for (const m of g.warnings) take.warnings.push(`glove: ${m}`);
        if (g.hands.left || g.hands.right) glove = g;
      }
    }
    return { take, files, color, rig: rigFromCalibration(take.calibration), decoder, glove };
  }

  private afterOpen() {
    this.polishCache = null;
    this.link = { scale: 1, offsetSec: 0 };
    this.anchors = [];
    this.confirmed = false;
    this.method = 'none';
    this.undoStack = []; this.redoStack = [];
    this.dirty = false;
    this.t = 0; this.splitSlot = 0; this.splitEgo = 0; this.mode = 'linked';
    this.cutIn = this.cutOut = null;
    this.focus = this.ego ? 'E' : 'T';
    // Two takes exported together by this viewer carry the same tag: they are already aligned.
    const a = this.tracin?.meta?.movin_alignment, b = this.ego?.metadata?.movin_alignment;
    if (a && b && a.pair === b.pair) {
      this.link = { scale: 1, offsetSec: a.offsetSec };
      this.method = 'manual';
      this.confirmed = true;
      this.trim = !!this.trimRange;
    } else {
      // recorded together: start from the times the two devices wrote down (not confirmed: a person still checks it)
      const rec = this.recordedOffset();
      if (rec) { this.link = { scale: 1, offsetSec: rec.offsetSec }; this.method = 'clock'; this.t = Math.max(0, Math.round(rec.offsetSec * 60) / 60); }
    }
    this.setStatus('');
  }
  tracinFiles: FolderFiles | null = null;
  egoFiles: FolderFiles | null = null;
  /** The decoded EGO frame of a take frame (exported takes can hold samples that are not take frames). */
  egoFrameImage(frame: number) { return this.egoDecoder!.get(this.ego!.sampleOf(frame)); }

  /**
   * Write both takes, cut to their common part, into `out`: one folder per take, same formats as the
   * originals, video copied without re-encoding. Opening the two folders again gives an aligned pair.
   */
  async exportAligned(out: DirSink, onProgress: (m: string) => void): Promise<string[]> {
    if (!this.hasPair) return this.exportSingle(out, onProgress);
    const r = this.exportRange;
    if (!r) throw new Error(this.hasCut ? 'In / Out leaves nothing of the common part.' : 'The takes do not overlap.');
    const vf = this.tracinFiles?.get('video.mp4');
    const video = vf && this.tracinVideo ? { src: fileSource(vf), index: this.tracinVideo } : null;
    const names = await exportAlignedPair({ tracin: this.tracin!, video, ego: this.ego!, egoFiles: this.egoFiles!, link: this.link, slot: r.slot!, egoFrames: r.ego!, out, onProgress });
    this.dirty = false;
    return names;
  }
  /** One take alone, cut to In/Out, written as `<name>_trim` in its own format. */
  private async exportSingle(out: DirSink, onProgress: (m: string) => void): Promise<string[]> {
    const r = this.exportRange;
    if (!r) throw new Error('Nothing to export.');
    if (this.tracin) {
      const T = this.tracin, name = `${T.name.replace(/(_aligned|_trim)+$/i, '')}_trim`;
      const vf = this.tracinFiles?.get('video.mp4');
      const video = vf && this.tracinVideo ? { src: fileSource(vf), index: this.tracinVideo } : null;
      await exportTracin(T, video, r.slot!, null, await out.dir(name), (f) => onProgress(`TRACIN ${(f * 100).toFixed(0)}%`));
      return [name];
    }
    const E = this.ego!, name = `${E.name.replace(/(_aligned|_trim)+$/i, '')}_trim`;
    await exportEgo(E, this.egoFiles!, r.ego!, null, await out.dir(name), (f) => onProgress(`EGO ${(f * 100).toFixed(0)}%`));
    return [name];
  }
  /** Close one side (used when the selected entry has no take of that kind). */
  drop(kind: 'tracin' | 'ego') { if (kind === 'tracin') { this.closeTracin(); this.tracinFiles = null; } else { this.closeEgo(); this.egoFiles = null; } this.afterOpen(); }
  closeTracin() { this.pause(); this.tracinDecoder?.close(); this.tracinDecoder = null; this.tracinVideo = null; this.tracin = null; }
  closeEgo() { this.pause(); this.stopHands(); this.egoDecoder?.close(); this.egoDecoder = null; this.ego = null; this.glove = null; this.rig = null; this.hands = null; }

  // ---- hands ----

  /** EGO frames worth tracking: those inside the TRACIN take when a pair is open, otherwise all. */
  get handsRange(): [number, number] | null {
    const E = this.ego;
    if (!E || !E.frameCount) return null;
    let f0 = 0, f1 = E.frameCount - 1;
    if (this.tracin) {
      const end = this.tracin.duration;
      while (f0 < f1 && this.sessionTimeOfEgo(E.time[f0]) < -E.period) f0++;
      while (f1 > f0 && this.sessionTimeOfEgo(E.time[f1]) > end) f1--;
    }
    return [f0, f1];
  }
  /**
   * Track the wearer's hands over the EGO take with the bundled hand model. `flip` is the viewer's
   * "rotate 180°" (camera worn upside down). The result is kept in `hands`; a second run replaces it.
   */
  async trackHands(flip: boolean): Promise<string | null> {
    const E = this.ego, rig = this.rig, range = this.handsRange;
    if (!E || !this.egoDecoder || !range) return 'No EGO video to track.';
    if (!rig) return 'This EGO take has no stereo calibration (calibration.json).';
    if (this.handsBusy) return null;
    this.handsStop = false;
    this.handsBusy = { done: 0, total: range[1] - range[0] + 1 };
    this.emit();
    try {
      if (!loadHandModel) return 'This build has no hand tracking.';
      Session.handModel ??= loadHandModel();
      const model = await Session.handModel;
      let last = 0;
      const track = await trackTake(E, rig, model, { flip }, this.egoColor, range[0], range[1], (done, total) => {
        this.handsBusy = { done, total };
        const now = performance.now();
        if (now - last > 200) { last = now; this.emit(); }
        return !this.handsStop && this.ego === E;
      });
      if (this.ego !== E) return null; // another take was opened meanwhile
      this.hands = track;
      this.applyPolish();
      return null;
    } catch (e) {
      Session.handModel = null;
      return `Hand tracking failed: ${(e as Error).message}`;
    } finally { this.handsBusy = null; this.emit(); }
  }
  stopHands() { this.handsStop = true; }

  /**
   * The TRACIN fingers polished with the tracked EGO hands, for the alignment as it is now; null when there
   * is no pair, no tracked hands or no skeleton. Worked out on first use and again when the alignment moves.
   */
  get polish(): PolishResult | null {
    const T = this.tracin, E = this.ego, H = this.hands;
    if (!T || !E || !H || !T.boneOffsets) return null;
    const c = this.polishCache;
    if (c && c.hands === H && c.take === T && c.scale === this.link.scale && c.offsetSec === this.link.offsetSec && c.mode === this.polishMode) return c.result;
    const egoTime = new Float64Array(E.frameCount);
    for (let f = 0; f < E.frameCount; f++) egoTime[f] = this.sessionTimeOfEgo(E.time[f]);
    const result = polishFingers({ slotCount: T.slotCount, rot: T.rot, joints: T.joints, offsets: T.boneOffsets, egoTime, hands: H.frames }, { mode: this.polishMode });
    this.polishCache = { hands: H, take: T, scale: this.link.scale, offsetSec: this.link.offsetSec, mode: this.polishMode, result };
    return result;
  }
  private polishTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The polish for the screen. Working it out takes about half a second for a minute and a half of take, too
   * long to do on every step while the alignment is being moved: when it is out of date this returns the
   * last one (of the same takes and hands) and has a new one worked out a moment later, which then shows.
   */
  get polishShown(): PolishResult | null {
    const T = this.tracin, H = this.hands, c = this.polishCache;
    if (!T || !this.ego || !H || !T.boneOffsets) return null;
    if (c && c.hands === H && c.take === T && c.scale === this.link.scale && c.offsetSec === this.link.offsetSec && c.mode === this.polishMode) return c.result;
    this.polishTimer ??= setTimeout(() => { this.polishTimer = null; void this.polish; this.emit(); }, 250);
    return c && c.hands === H && c.take === T && c.mode === this.polishMode ? c.result : null;
  }
  setUsePolished(v: boolean) { this.usePolished = v; this.applyPolish(); this.emit(); }
  setPolishMode(m: 'blend' | 'swap') { this.polishMode = m; this.applyPolish(); this.emit(); }
  /**
   * How much of TRACIN's own finger movement the blend uses, as learned on this take: for the bend of the
   * four knuckles, and for every other angle. Null when the fingers are swapped or nothing was learned.
   */
  get tracinShare(): { knuckleBend: number; others: number } | null {
    const b = this.polishShown?.blend;
    if (!b) return null;
    let k = 0, nk = 0, o = 0, no = 0;
    for (const side of ['left', 'right'] as const) for (let j = 0; j < 30; j++) {
      if (!(b[side].frames > 0)) continue;
      if (j % 6 === 0 && j >= 6) { k += b[side].gain[j]; nk++; } else { o += b[side].gain[j]; no++; }
    }
    return nk && no ? { knuckleBend: k / nk, others: o / no } : null;
  }
  /** Puts the polished motion in front of the views, or takes it away again. */
  private applyPolish() {
    const T = this.tracin;
    if (!T) return;
    const p = this.usePolished ? this.polishShown : null;
    // keep the same object while nothing changed: the views redraw (and decode again) when it is a new one
    if (!p) T.shown = null;
    else if (T.shown?.rot !== p.rot) T.shown = { rot: p.rot, joints: p.joints };
  }
  /**
   * Write the TRACIN take with the polished fingers as a take folder of its own. The whole take is written,
   * in the same format; only the finger rotations of the slots where EGO saw the hand differ. A take that is
   * half of an aligned pair keeps its alignment tag, so it opens with the same EGO take as before.
   */
  async exportPolished(out: DirSink, onProgress: (m: string) => void): Promise<string> {
    const T = this.tracin, E = this.ego, H = this.hands, p = this.polish;
    if (!T || !E || !H || !p) throw new Error('Track the hands of a TRACIN + EGO pair first.');
    const aligned = /_aligned$/i.test(T.name);
    let name = `${T.name.replace(/(_aligned|_trim)+$/i, '').replace(/(_polished)+$/i, '')}_polished${aligned ? '_aligned' : ''}`;
    if (name === T.name) name += '_2'; // never the name of the take being read
    const vf = this.tracinFiles?.get('video.mp4');
    const video = vf && this.tracinVideo ? { src: fileSource(vf), index: this.tracinVideo } : null;
    const sides = (slot: number) => (['left', 'right'] as const).filter((s) => p.weight[s][slot] > 0);
    const dir = await out.dir(name);
    await exportTracin(T, video, [0, T.slotCount - 1], T.meta?.movin_alignment ?? null, dir, (f) => onProgress(`TRACIN ${(f * 100).toFixed(0)}%`), {
      payload: (slot, payload) => patchMotionPayload(payload, p.rot.subarray(slot * 220, slot * 220 + 220), sides(slot)),
      flags: (slot) => (p.weight.left[slot] > 0 ? 16 : 0) | (p.weight.right[slot] > 0 ? 32 : 0),
      meta: { movin_hand_polish: { schema: 'movin.hand_polish/1', source: T.name, ego: E.name, model: H.model, method: this.polishMode, offsetSec: +this.link.offsetSec.toFixed(6), stats: p.stats,
        // blend: per hand, for each finger bone (thumb first, 3 per finger) and each of its two swing angles (bend, spread),
        // how much of TRACIN's own movement was used and how well it had followed EGO on this take
        ...(p.blend ? { tracin: { left: { gain: Array.from(p.blend.left.gain, (v) => +v.toFixed(2)), correlation: Array.from(p.blend.left.correlation, (v) => (Number.isFinite(v) ? +v.toFixed(2) : null)) }, right: { gain: Array.from(p.blend.right.gain, (v) => +v.toFixed(2)), correlation: Array.from(p.blend.right.correlation, (v) => (Number.isFinite(v) ? +v.toFixed(2) : null)) } } } : {}),
        exportedAt: new Date().toISOString() } },
    });
    // which slots were changed and by how much, for whoever uses the take
    const rows = ['slot,left_weight,right_weight'];
    for (let k = 0; k < T.slotCount; k++) rows.push(`${k},${p.weight.left[k].toFixed(3)},${p.weight.right[k].toFixed(3)}`);
    const w = await dir.file('hand_polish.csv'); await w.write(new TextEncoder().encode(rows.join('\n') + '\n')); await w.close();
    // the 30 Hz table of an aligned pair still holds: the slots are the same
    const sync = this.tracinFiles?.get('sync.csv');
    if (sync) { const f = await dir.file('sync.csv'); await f.write(new Uint8Array(await sync.arrayBuffer())); await f.close(); }
    return name;
  }

  // ---- time ----

  get hasPair() { return !!this.tracin && !!this.ego; }
  get tb(): TimeBases {
    const ego = this.ego!;
    return { periodT: PT, egoTime: (f) => ego.time[Math.max(0, Math.min(ego.frameCount - 1, f))], egoGapBefore: (f) => ego.gapBefore(f) };
  }
  /** session time -> EGO take time */
  egoTimeAt(t: number) { return this.tracin ? (t - this.link.offsetSec) / this.link.scale : t; }
  /** EGO take time -> session time */
  sessionTimeOfEgo(tE: number) { return this.tracin ? this.link.scale * tE + this.link.offsetSec : tE; }
  /** When on, the session is cut to the part both takes cover, so both have the same length. */
  trim = false;
  setTrim(v: boolean) { this.trim = v && !!this.trimRange; if (this.trim) this.seek(this.t); else this.emit(); }
  /**
   * The common part on the TRACIN slot grid: first and last slot that have an EGO frame, and the EGO
   * frames nearest to them. Both sides then cover the same time span.
   */
  get trimRange(): { slot: [number, number]; ego: [number, number]; t: [number, number] } | null { return this.pairRange(null); }
  private pairRange(cut: [number, number] | null): { slot: [number, number]; ego: [number, number]; t: [number, number] } | null {
    if (!this.hasPair) return null;
    const r = pairRange({ slotCount: this.tracin!.slotCount, slotSub: this.tracin!.slots.sub, egoTime: this.ego!.time, egoPeriod: this.ego!.period, link: this.link, cut });
    return r && { ...r, t: [r.slot[0] * PT, r.slot[1] * PT] };
  }

  // ---- trim (In / Out) ----
  // A part of the session picked by hand, independent of the alignment. It is kept in session time, which
  // is the TRACIN time axis when TRACIN is open, so shifting EGO does not move it. Export writes only this part.
  cutIn: number | null = null;
  cutOut: number | null = null;
  /** In at the playhead; an Out before it is dropped. */
  setIn(t = this.t) { this.cutIn = this.snap(t); if (this.cutOut != null && this.cutOut <= this.cutIn) this.cutOut = null; this.emit(); }
  /** Out at the playhead (the frame shown is kept); an In after it is dropped. */
  setOut(t = this.t) { this.cutOut = this.snap(t); if (this.cutIn != null && this.cutIn >= this.cutOut) this.cutIn = null; this.emit(); }
  clearCut() { this.cutIn = this.cutOut = null; this.emit(); }
  get hasCut() { return this.cutIn != null || this.cutOut != null; }
  private snap(t: number) {
    const [a, b] = this.range;
    const v = Math.max(a, Math.min(b, t));
    if (this.tracin) return Math.round(v / PT) * PT;
    const E = this.ego; if (!E) return v;
    const f = E.nearestFrame(v); return f < 0 ? v : E.time[f];
  }
  /** The hand-picked part as [in, out] in session time; open ends run to the take ends. */
  get cut(): [number, number] | null { return this.hasCut ? [this.cutIn ?? -Infinity, this.cutOut ?? Infinity] : null; }
  /**
   * What Export writes. A pair: the common part, cut to In/Out. One take alone: that take cut to In/Out.
   * `t` is in session time and inclusive of the last frame's start.
   */
  get exportRange(): { slot: [number, number] | null; ego: [number, number] | null; t: [number, number] } | null {
    const cut = this.cut;
    if (this.hasPair) { const r = this.pairRange(cut); return r && { slot: r.slot, ego: r.ego, t: r.t }; }
    if (this.tracin) {
      const n = this.tracin.slotCount;
      const s0 = Math.max(0, cut ? Math.round(Math.max(0, cut[0]) / PT) : 0), s1 = Math.min(n - 1, cut && Number.isFinite(cut[1]) ? Math.round(cut[1] / PT) : n - 1);
      return s1 > s0 ? { slot: [s0, s1], ego: null, t: [s0 * PT, s1 * PT] } : null;
    }
    if (this.ego) {
      const E = this.ego;
      let f0 = 0, f1 = E.frameCount - 1;
      if (cut) { while (f0 < f1 && E.time[f0] < cut[0] - 1e-6) f0++; while (f1 > f0 && E.time[f1] > cut[1] + 1e-6) f1--; }
      return f1 > f0 ? { slot: null, ego: [f0, f1], t: [E.time[f0], E.time[f1]] } : null;
    }
    return null;
  }
  /** Length of what Export writes, in seconds (the last frame counted whole). */
  get exportSeconds(): number {
    const r = this.exportRange;
    if (!r) return 0;
    return r.t[1] - r.t[0] + (this.tracin ? PT : this.ego!.period);
  }

  /** [start, end] of the session in session time (the common part when trimmed) */
  get range(): [number, number] {
    const tr = this.trim ? this.trimRange : null;
    if (tr) return tr.t;
    // TRACIN is the reference: its take is the time axis and never moves. Shifting only slides EGO along it;
    // whatever EGO has outside the TRACIN take is not shown (it is trimmed away on export anyway).
    if (this.tracin) return [0, this.tracin.duration];
    return this.ego ? [0, this.ego.duration] : [0, 1];
  }
  /** overlap of the two takes in session time, or null */
  get overlap(): [number, number] | null {
    if (!this.hasPair) return null;
    const a = Math.max(0, this.sessionTimeOfEgo(0)), b = Math.min(this.tracin!.duration, this.sessionTimeOfEgo(this.ego!.duration));
    return b > a ? [a, b] : null;
  }

  /**
   * What is on screen. Paused and stepping use the nearest frame; playback uses the latest frame at or
   * before t so that it never shows the future (PLAN 5.4).
   */
  get view(): View {
    let slot = -1, egoFrame = -1;
    if (this.mode === 'split') { slot = this.tracin ? this.splitSlot : -1; egoFrame = this.ego ? this.splitEgo : -1; }
    else {
      if (this.tracin) {
        const i = this.playing ? Math.floor(this.t / PT + 1e-6) : Math.floor(this.t / PT + 0.5 + 1e-9);
        slot = i >= 0 && i < this.tracin.slotCount ? i : -1;
      }
      if (this.ego) { const tE = this.egoTimeAt(this.t); egoFrame = this.playing ? this.ego.latestFrame(tE) : this.ego.nearestFrame(tE); }
    }
    const sample = slot >= 0 && this.tracin && this.tracinVideo ? this.tracin.videoSampleOf(slot, this.tracinVideo.count) : -1;
    return { slot, sample, egoFrame };
  }

  seek(t: number) {
    const [a, b] = this.range;
    t = Math.max(a, Math.min(b, t));
    // the paused playhead sits on the finest grid of the session: the TRACIN slot grid
    this.t = this.tracin && !this.playing ? Math.round(t / PT) * PT : t;
    this.emit();
  }
  /** Step by n units: TRACIN slots in linked mode, frames of the focused source in split mode. */
  step(n: number) {
    this.pause();
    if (this.mode === 'split') {
      if (this.focus === 'T' && this.tracin) this.splitSlot = Math.max(0, Math.min(this.tracin.slotCount - 1, this.splitSlot + n));
      else if (this.ego) this.splitEgo = Math.max(0, Math.min(this.ego.frameCount - 1, this.splitEgo + n));
      this.emit();
    } else if (this.tracin) this.seek(this.t + n * PT);
    else if (this.ego) { const f = Math.max(0, Math.min(this.ego.frameCount - 1, this.ego.nearestFrame(this.t) + n)); this.t = this.ego.time[f]; this.emit(); }
  }
  /** Move the focused source by seconds (split mode), or the session (linked mode). */
  jump(sec: number) {
    if (this.mode === 'split') {
      if (this.focus === 'T') this.step(Math.round(sec / PT));
      else if (this.ego) this.step(Math.round(sec / this.ego.period));
    } else this.seek(this.t + sec);
  }

  play() {
    if (this.playing || this.mode === 'split') return;
    const [, end] = this.range;
    if (this.t >= end - PT) this.t = this.range[0];
    this.playing = true;
    this.lastTick = performance.now();
    const tick = (now: number) => {
      if (!this.playing) return;
      // the first tick's time stamp is the start of its frame, which can lie before play() was called: time
      // must not run backwards then (from the first frame it went below 0 and the pictures went black)
      this.t += (Math.max(0, now - this.lastTick) / 1000) * this.rate;
      this.lastTick = Math.max(now, this.lastTick);
      if (this.t >= this.range[1]) { this.t = this.range[1]; this.pause(); return; }
      this.emit();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
    this.emit();
  }
  pause() {
    if (!this.playing) return;
    this.playing = false;
    cancelAnimationFrame(this.raf);
    if (this.tracin) this.t = Math.round(this.t / PT) * PT;
    this.emit();
  }
  toggle() { this.playing ? this.pause() : this.play(); }

  // ---- alignment ----

  private snapshot(): Snapshot { return { link: { ...this.link }, anchors: this.anchors.map((a) => ({ ...a })), confirmed: this.confirmed, method: this.method }; }
  private commit(before: Snapshot) { this.undoStack.push(before); if (this.undoStack.length > 200) this.undoStack.shift(); this.redoStack = []; this.dirty = true; }
  private restore(s: Snapshot) { this.link = s.link; this.anchors = s.anchors; this.confirmed = s.confirmed; this.method = s.method; this.dirty = true; this.trim = s.confirmed && !!this.trimRange; this.emit(); }
  get canUndo() { return this.undoStack.length > 0; }
  undo() { const s = this.undoStack.pop(); if (s) { this.redoStack.push(this.snapshot()); this.restore(s); } }
  redo() { const s = this.redoStack.pop(); if (s) { this.undoStack.push(this.snapshot()); this.restore(s); } }

  /** Positive delta delays the EGO content (it appears later on the session timeline). */
  nudge(deltaSec: number) {
    if (!this.hasPair || this.confirmed) return; // a confirmed alignment is locked until "Edit alignment"
    const off = this.onSlotGrid(this.link.offsetSec + deltaSec);
    if (Math.abs(off - this.link.offsetSec) < 1e-9) return; // snapped back to where it was (a small drag): nothing to undo
    const before = this.snapshot();
    this.link = { ...this.link, offsetSec: off };
    this.method = 'manual';
    this.confirmed = false; // any change drops the confirmation
    this.trim = false;
    this.commit(before);
    this.emit();
  }
  /**
   * The offset moved so that the EGO frame nearest to the playhead starts exactly on a TRACIN slot. Manual
   * alignment then always leaves EGO on the slot grid where it was judged (dt 0 there), whichever way it was
   * moved: the step buttons, a step past either end of the EGO take, or dragging the EGO bar.
   */
  private onSlotGrid(off: number): number {
    const E = this.ego!, s = this.link.scale, slotT = Math.round(this.t / PT) * PT;
    const f = E.nearestFrame((slotT - off) / s);
    // the playhead is inside the EGO take: its EGO frame goes onto the playhead's slot (as the step keys do)
    if (f >= 0) return slotT - s * E.time[f];
    // outside it: the nearest end of the EGO take goes onto its nearest slot
    const end = (slotT - off) / s < E.time[0] ? 0 : E.frameCount - 1;
    const tf = s * E.time[end] + off;
    return off + Math.round(tf / PT) * PT - tf;
  }
  nudgeSlots(n: number) { this.nudge(n * PT); }
  nudgeEgoFrames(n: number) { if (this.ego) this.nudge(n * this.link.scale * this.ego.gapBefore(Math.max(1, this.view.egoFrame))); }
  setOffset(sec: number) { this.nudge(sec - this.link.offsetSec); }
  /**
   * Step only the EGO picture by n frames while the TRACIN picture stays. This is the whole manual
   * alignment: bring both pictures to the same instant and the offset follows from the two frames on
   * screen (the EGO frame is put exactly on the playhead).
   */
  stepEgoOnly(n: number) {
    if (!this.hasPair) return;
    this.pause();
    const E = this.ego!, cur = this.view.egoFrame, target = cur + n;
    if (cur >= 0 && target >= 0 && target < E.frameCount) this.setOffset(this.t - this.link.scale * E.time[target]);
    // past either end of the EGO take the shift simply continues in whole frames, so EGO can also be
    // placed later than the playhead (the usual case: EGO starts recording after TRACIN)
    else this.nudge(-n * this.link.scale * E.period);
  }

  enterSplit() {
    if (!this.hasPair || this.mode === 'split') return;
    this.pause();
    const v = this.view;
    this.splitSlot = v.slot >= 0 ? v.slot : Math.max(0, Math.min(this.tracin!.slotCount - 1, Math.round(this.t / PT)));
    this.splitEgo = v.egoFrame >= 0 ? v.egoFrame : this.egoTimeAt(this.t) < 0 ? 0 : this.ego!.frameCount - 1;
    this.mode = 'split';
    this.emit();
  }
  /** Leave split mode without changing the offset; the session follows the TRACIN position. */
  leaveSplit() {
    if (this.mode !== 'split') return;
    this.mode = 'linked';
    this.t = this.splitSlot * PT;
    this.emit();
  }
  setFocus(f: Focus) { this.focus = f; this.emit(); }

  private canAnchor(): string | null {
    const v = this.view;
    if (v.slot < 0 || v.egoFrame < 0) return 'Both sources must show a frame inside their take.';
    if (this.tracinVideo && v.sample < 0 && !this.tracin!.hasPose(v.slot)) return 'This frame has neither a video frame nor a pose.';
    return null;
  }
  private makeAnchor(pick: Pick, grade: Anchor['grade']): Anchor {
    const v = this.view, w = this.ego!.where(v.egoFrame);
    return { id: `a${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`, slot: v.slot, slotSeq: this.tracin!.slots.firstSlotSeq + v.slot,
      egoFrame: v.egoFrame, egoFile: w?.file, egoSample: w?.sample, pick, grade, enabled: true };
  }
  /**
   * "Align here" (split mode): the two frames on screen become the same instant. This is a coarse
   * placement: it sets the offset and replaces earlier coarse anchors.
   */
  alignHere(): string | null {
    if (!this.hasPair) return 'No pair is open.';
    const why = this.canAnchor();
    if (why) return why;
    const before = this.snapshot();
    const a = this.makeAnchor('instant', 'coarse');
    this.anchors = [...this.anchors.filter((x) => x.grade !== 'coarse'), a];
    this.applySolution(true, a);
    this.mode = 'linked';
    this.t = a.slot * PT;
    this.commit(before);
    this.emit();
    return null;
  }
  /** Add a fine anchor from the two frames on screen (works in both modes). */
  addAnchor(pick: Pick): string | null {
    if (!this.hasPair) return 'No pair is open.';
    if (this.playing) return 'Anchors can only be set while paused.';
    const why = this.canAnchor();
    if (why) return why;
    const before = this.snapshot();
    const a = this.makeAnchor(pick, 'fine');
    this.anchors = [...this.anchors, a];
    const bad = invertedAnchors(this.anchors);
    if (bad.includes(a.id)) { a.enabled = false; }
    this.applySolution(false, a);
    if (this.mode === 'split') { this.mode = 'linked'; this.t = a.slot * PT; }
    this.commit(before);
    this.emit();
    return bad.includes(a.id) ? 'Disabled: its order is inverted against another anchor.' : null;
  }
  toggleAnchor(id: string) { const before = this.snapshot(); this.anchors = this.anchors.map((a) => (a.id === id ? { ...a, enabled: !a.enabled } : a)); this.applySolution(false); this.commit(before); this.emit(); }
  removeAnchor(id: string) { const before = this.snapshot(); this.anchors = this.anchors.filter((a) => a.id !== id); this.applySolution(false); this.commit(before); this.emit(); }
  setAnchorPick(id: string, pick: Pick) { const before = this.snapshot(); this.anchors = this.anchors.map((a) => (a.id === id ? { ...a, pick } : a)); this.applySolution(false); this.commit(before); this.emit(); }
  /** Show the two stored frames of an anchor directly, without going through the transport. */
  gotoAnchor(id: string) {
    const a = this.anchors.find((x) => x.id === id);
    if (!a) return;
    this.pause();
    this.mode = 'linked';
    this.t = a.slot * PT;
    this.emit();
  }
  get solution(): Solution | null { return this.hasPair ? solve(this.anchors, this.tb, this.link.scale) : null; }
  /** Recompute the offset from the anchors. Fine tuning laid on top of the anchors is discarded. */
  private applySolution(_coarse: boolean, _latest?: Anchor) {
    const s = this.solution;
    if (s) { this.link = { ...this.link, offsetSec: s.offsetSec }; this.method = 'manual'; }
    this.confirmed = false;
    this.trim = false;
  }

  /**
   * Where the EGO take starts on the TRACIN time axis according to the clocks in the two takes. Only for a
   * TRACIN take that started this EGO recording itself (capture.aux names the camera or the recording): the
   * recording device set the camera's clock just before, so both takes carry times on one clock. TRACIN slot
   * times are the sensor's frame times; EGO frame times are when the camera host received the frames, which
   * is some tens of milliseconds after they were exposed, so EGO tends to come out slightly late.
   */
  recordedOffset(): { offsetSec: number; aux: any } | null {
    const T = this.tracin, E = this.ego;
    if (!T || !E || !E.hostEpochUs) return null;
    const base = (n: string) => n.replace(/(_aligned|_trim)+$/i, '');
    const aux = (T.meta?.capture?.aux as any[] | undefined)?.find((a) => (a?.id && E.deviceId && String(a.id).toUpperCase() === E.deviceId && (!a.rec_name || base(E.name) === a.rec_name)) || (a?.rec_name && a.rec_name === base(E.name)));
    if (!aux || T.meta?.movin_alignment || E.metadata?.movin_alignment) return null; // a cut take no longer starts where its clocks say
    const cs = E.clockSource();
    if (cs !== 'client' && cs !== 'ntp') return null;
    let i = 0;
    while (i < T.slotCount && T.slots.frameTimeNs[i] === 0n) i++;
    if (i >= T.slotCount) return null;
    // EGO frame 0 minus TRACIN slot 0, both in epoch time; BigInt keeps the nanoseconds
    const offsetSec = Number(BigInt(Math.round(E.hostEpochUs)) * 1000n - T.slots.frameTimeNs[i]) / 1e9 + i * PT;
    if (offsetSec >= T.duration || offsetSec + E.duration <= 0) return null;
    return { offsetSec, aux };
  }
  /** Candidate: both takes start at the same instant. */
  useStartAligned() { const before = this.snapshot(); this.link = { scale: 1, offsetSec: 0 }; this.method = 'start'; this.confirmed = false; this.trim = false; this.commit(before); this.emit(); }
  /** Candidate from the clocks: EGO camera clock (frame_map.csv) vs the TRACIN recording device clock. */
  clockCandidate(): { offsetSec: number; note: string } | null {
    const T = this.tracin, E = this.ego;
    if (!T || !E || !E.hostEpochUs) return null;
    const cs = E.clockSource();
    if (cs !== 'client' && cs !== 'ntp') return null;
    const startWall = T.meta?.start_wall_ms;
    if (typeof startWall !== 'number') return null;
    // slot 0 on the recording device clock: start_wall_ms + rxMs - (i/60); the minimum over slots removes most of the delivery delay
    let best = Infinity;
    for (let i = 0; i < T.slotCount; i++) if (T.slots.presence[i]) best = Math.min(best, startWall + T.slots.rxMs[i] - i * PT * 1000);
    if (!Number.isFinite(best)) return null;
    const offsetSec = (E.hostEpochUs / 1000 - best) / 1000;
    // takes recorded at different times do not overlap on the clock: there is no candidate then
    if (offsetSec >= T.duration || offsetSec + E.duration <= 0) return null;
    return { offsetSec, note: `EGO clock source ${cs}; latency bias is not corrected.` };
  }
  useClockCandidate() { const c = this.clockCandidate(); if (!c) return; const before = this.snapshot(); this.link = { scale: 1, offsetSec: c.offsetSec }; this.method = 'none'; this.confirmed = false; this.trim = false; this.commit(before); this.emit(); }
  /** Confirming the alignment also cuts the session to the common part; any later change undoes both. */
  confirm(v: boolean) { const before = this.snapshot(); this.confirmed = v; this.commit(before); this.setTrim(v); this.emit(); }

  get sentence(): string { return this.hasPair ? describeOffset(this.link, PT, this.ego!.period) : ''; }

  // ---- record ----

  toRecord(): AlignmentRecord {
    return {
      schema: 'mssv.alignment/1',
      tracin: { name: this.tracin!.name, firstSlotSeq: this.tracin!.slots.firstSlotSeq, slotCount: this.tracin!.slotCount },
      ego: { name: this.ego!.name, frameCount: this.ego!.frameCount, timeBasis: this.ego!.timeBasis, periodSec: +this.ego!.period.toFixed(9) },
      scale: this.link.scale, offsetSec: +this.link.offsetSec.toFixed(6), method: this.method, confirmed: this.confirmed, anchors: this.anchors,
      common: (() => { const tr = this.trimRange; return tr ? { slot: tr.slot, slotSeq: [this.tracin!.slots.firstSlotSeq + tr.slot[0], this.tracin!.slots.firstSlotSeq + tr.slot[1]], egoFrame: tr.ego, durationSec: +(tr.t[1] - tr.t[0] + PT).toFixed(6) } : null; })(),
      savedAt: new Date().toISOString(), app: `movin-sixthsense-viewer ${__APP_VERSION__}`,
    };
  }
  /** Returns warnings about a record that does not match the open takes. */
  loadRecord(text: string): string[] {
    const r = parseRecord(text);
    const warn: string[] = [];
    if (this.tracin && (r.tracin.firstSlotSeq !== this.tracin.slots.firstSlotSeq || r.tracin.slotCount !== this.tracin.slotCount)) warn.push('The record belongs to a different TRACIN take.');
    if (this.ego && r.ego.frameCount !== this.ego.frameCount) warn.push('The record belongs to a different EGO take.');
    if (this.ego && r.ego.timeBasis !== this.ego.timeBasis) warn.push(`EGO time basis differs (${r.ego.timeBasis} → ${this.ego.timeBasis}); re-solved from anchors when there are any.`);
    const before = this.snapshot();
    this.link = { scale: r.scale, offsetSec: r.offsetSec };
    this.anchors = r.anchors; this.method = r.method; this.confirmed = r.confirmed && warn.length === 0;
    if (warn.length && this.solution) this.link = { ...this.link, offsetSec: this.solution.offsetSec }; // re-solve from the frame identifiers
    this.commit(before);
    this.dirty = false;
    this.setTrim(this.confirmed);
    this.emit();
    return warn;
  }

  /**
   * Mapping table: for every TRACIN slot the nearest EGO frame and dt = EGO - TRACIN (ms).
   * When trimmed, only the common part is written, so every row has data on both sides.
   */
  mappingCsv(): string {
    const T = this.tracin!, E = this.ego!;
    const rows = ['slot,slot_seq,tracin_video_sample,ego_frame,ego_file,ego_sample,ego_capture_seq,dt_ms,status'];
    const samples = this.tracinVideo?.count ?? 0;
    const tr = this.trim ? this.trimRange : null;
    for (let i = tr ? tr.slot[0] : 0; i <= (tr ? tr.slot[1] : T.slotCount - 1); i++) {
      const f = E.nearestFrame(this.egoTimeAt(i * PT));
      const vs = T.videoSampleOf(i, samples);
      if (f < 0) { rows.push(`${i},${T.slots.firstSlotSeq + i},${vs < 0 ? '' : vs},,,,,,out_of_range`); continue; }
      const w = E.where(f)!;
      const dt = (this.sessionTimeOfEgo(E.time[f]) - i * PT) * 1000;
      rows.push(`${i},${T.slots.firstSlotSeq + i},${vs < 0 ? '' : vs},${f},${w.file},${w.sample},${E.captureSeq ? E.captureSeq[f] : ''},${dt.toFixed(3)},ok`);
    }
    return rows.join('\n') + '\n';
  }
}
