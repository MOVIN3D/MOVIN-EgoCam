import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Box, ChevronLeft, ChevronRight, Database, ExternalLink, FolderOpen, Loader2, Maximize2, Minimize2, Pause, Play, SkipBack, SkipForward, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import movinMark from '../../build/icon.png';
import { EgoTake } from '../core/ego/take';
import { FolderFiles, groupByFolder } from '../core/io';
import { PairEntry, TakeRef, isAlignedExport, pairTakes, timeFromName } from '../core/pairing';
import { remoteFolders } from '../core/remote';
import { FLAGS, presenceCounts } from '../core/tracin/take';
import { AlignPanel } from './AlignPanel';
import { GlovePanel } from './GlovePanel';
import { HandsPanel } from './HandsPanel';
import { MotionPanel } from './MotionPanel';
import { Notices } from './Notices';
import { Scene3D, makeViewSync } from './Scene3D';
import { Timeline } from './Timeline';
import { EgoStereo, TracinPictures } from './VideoPanels';
import { PT, Session } from './session';

/** The hand panel can be left out of a build: VITE_HANDS=0 npm run dist */
const HANDS = import.meta.env.VITE_HANDS !== '0';

/** Where the sample recordings of the web build lie (a folder with manifest.json); empty in the desktop app. */
const DATA_URL: string = import.meta.env.VITE_DATA_URL ?? '';

/** The address the page reads its samples from, if any. */
const sampleBase = () => new URLSearchParams(location.search).get('data') ?? DATA_URL;

/**
 * The web page shows the recordings of its server and nothing else: no folders from the disk, and no alignment
 * or export, which have nowhere to write. Where the desktop app has Open folder, it links to the dataset.
 */
const WEB = !!sampleBase();
/** The page of the dataset the samples come from, when their address is one of a Hugging Face dataset. */
const DATASET_PAGE = /^https:\/\/huggingface\.co\/datasets\/[^/]+\/[^/]+/.exec(sampleBase())?.[0] ?? null;
const datasetLink = (className: string) => DATASET_PAGE && (
  <Button asChild className={className}><a href={DATASET_PAGE} target="_blank" rel="noreferrer" title={`Opens ${DATASET_PAGE.replace("https://", "")} in a new tab: the recordings shown here, to download`}><Database data-icon="inline-start" />Get the dataset on Hugging Face<ExternalLink data-icon="inline-end" /></a></Button>
);

/** The recording the web page opens with: the name of its folder (VITE_DATA_FIRST, or `?first=`). Without it, the first of the list. */
const FIRST: string = new URLSearchParams(location.search).get('first') ?? import.meta.env.VITE_DATA_FIRST ?? '';
/** Where a recording lies on the server: the folder of its TRACIN take, or of its EGO take when it has no other. */
const pathOf = (p: PairEntry) => (p.tracin ?? p.ego)!.id.replace(/^\w+:/, '');
/**
 * The list of recordings. The desktop app lists them by the time they were recorded; the web page lists its
 * samples by their folders, in the order the dataset names them (T1, T2, …), which is not the order of recording.
 */
const listed = (lib: TakeRef[], manual: Record<string, string>, kept: Record<string, string>): PairEntry[] => {
  const all = pairTakes(lib, manual, 60, kept);
  return WEB ? all.sort((a, b) => pathOf(a).localeCompare(pathOf(b), undefined, { numeric: true })) : all;
};

interface Found extends TakeRef { files: FolderFiles }

/** Start of a recording: the folder name when it carries one, otherwise what the take's own metadata says. */
async function startOf(kind: Found['kind'], name: string, files: FolderFiles): Promise<number | null> {
  const t = timeFromName(name);
  if (t != null) return t;
  try {
    const f = kind === 'tracin' ? files.get('take.json') ?? files.get('take.start.json') : files.get('metadata.json');
    if (f) { const j = JSON.parse(await f.text()); const v = Date.parse(kind === 'tracin' ? j.started_at : j.start_time); if (isFinite(v)) return v; }
  } catch { /* unreadable metadata: the take simply has no known start */ }
  return null;
}

/** Every take folder among the given folders, whatever the folders are called: the content decides. */
async function classify(folders: Map<string, FolderFiles>, batch: number): Promise<Found[]> {
  const out: Found[] = [];
  for (const [folder, files] of folders) {
    const name = folder.split('/').pop() || folder || '(selected folder)';
    const kind = files.has('slots.idx') && files.has('chunks.idx') ? 'tracin' : EgoTake.isEgoFolder(files) ? 'ego' : null;
    // the id is the whole path: two recordings may hold take folders of the same name
    if (kind) out.push({ kind, id: `${kind}:${folder || name}`, name, parent: folder.split('/').slice(-2, -1)[0] ?? '', files, startMs: await startOf(kind, name, files), batch });
  }
  return out;
}

/** Files of a drag and drop, grouped by folder. Folders are walked to any depth. */
async function foldersOfDrop(items: DataTransferItemList): Promise<Map<string, FolderFiles>> {
  const roots = Array.from(items).map((i) => (i as any).webkitGetAsEntry?.()).filter(Boolean); // must be read before the first await
  const out = new Map<string, FolderFiles>();
  const walk = async (e: any, path: string) => {
    if (e.isFile) {
      const f = await new Promise<File>((res, rej) => e.file(res, rej));
      if (!out.has(path)) out.set(path, new Map());
      out.get(path)!.set(e.name, f);
    } else {
      const reader = e.createReader(), here = path ? `${path}/${e.name}` : e.name;
      for (;;) { // readEntries hands out the listing in batches
        const batch = await new Promise<any[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const c of batch) await walk(c, here);
      }
    }
  };
  for (const r of roots) await walk(r, '');
  return out;
}

const keyOf = (p: PairEntry) => `${p.tracin?.id ?? ''}|${p.ego?.id ?? ''}`;
const stamp = (ms: number) => new Date(ms).toLocaleString('en-CA', { hour12: false }).replace(',', '');
const gap = (sec: number) => { const a = Math.abs(sec), sign = sec < 0 ? '−' : '+'; return a < 90 ? `${sign}${Math.round(a)} s` : a < 5400 ? `${sign}${Math.round(a / 60)} min` : a < 172800 ? `${sign}${Math.round(a / 3600)} h` : `${sign}${Math.round(a / 86400)} d`; };

function LayerToggle({ label, checked, onChange, title }: { label: string; checked: boolean; onChange: () => void; title?: string }) {
  return (
    <label className="layer-toggle inline-flex items-center gap-1.5 whitespace-nowrap" title={title}>
      <Checkbox checked={checked} onCheckedChange={onChange} />{label}
    </label>
  );
}

export function App() {
  const session = useMemo(() => new Session(), []);
  const version = useSyncExternalStore(session.subscribe, session.getVersion);
  // every take handed to the viewer so far (Open folder and drops add up), and which pair is on screen
  const [lib, setLib] = useState<Found[]>([]);
  const [manual, setManual] = useState<Record<string, string>>({});
  const [current, setCurrent] = useState('');
  const [dropping, setDropping] = useState(false);
  // pairs made without clock evidence stay as they are when more folders are opened
  const [kept, setKept] = useState<Record<string, string>>({});
  const batchNo = useRef(0);
  const state = useRef({ lib, manual, current, kept });
  state.current = { lib, manual, current, kept };
  const entries = useMemo(() => listed(lib, manual, kept), [lib, manual, kept]);
  const [toast, setToast] = useState('');
  const [layers, setLayers] = useState({ skeleton: true, contour: true, keypoints: true, points: false, character: WEB, ego: false }); // the web page shows the character from the start
  // a take that comes with an offline motion shows it next to its own until told otherwise
  const [showOffline, setShowOffline] = useState(true);
  // the 3D views (one, or two side by side) share the view mode and the camera
  const [viewMode, setViewMode] = useState<'ego' | 'free'>(WEB ? 'free' : 'ego'); // the web page starts with the view from outside, where the character is seen whole
  const viewSync = useMemo(makeViewSync, []);
  // the TRACIN video sits in a corner of each 3D view, with that view's motion drawn on it; it can be made larger
  const [pictureBig, setPictureBig] = useState(false);
  const [pictureOnline, setPictureOnline] = useState<HTMLCanvasElement | null>(null);
  const [pictureOffline, setPictureOffline] = useState<HTMLCanvasElement | null>(null);
  const [rotate, setRotate] = useState(false);
  const [showHands, setShowHands] = useState(true);
  const [takeFingers, setTakeFingers] = useState(false);
  // Fill the window while keeping enough logical space for the review tools in smaller windows.
  const [[width, height], setViewport] = useState(() => [window.innerWidth, window.innerHeight]);
  const [inspectorMinimumHeight, setInspectorMinimumHeight] = useState(0);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const inspectorContentRef = useRef<HTMLDivElement>(null);
  // On a short display, scale to fit ordinary inspectors and allow scrolling for longer ones.
  const inspectorScale = inspectorMinimumHeight > 0 ? Math.max(0.8, height / inspectorMinimumHeight) : 1;
  // never 0: a window that reports no size yet (hidden, minimised) would make the sizes below 0 / 0
  const scale = Math.max(0.01, Math.min(1, width / 1600, height / 760, inspectorScale));
  useEffect(() => {
    const on = () => setViewport([window.innerWidth, window.innerHeight]);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  const pick = useRef<HTMLInputElement>(null);
  // the left-eye canvas doubles as the texture of the EGO camera shown in the 3D view
  const [egoView, setEgoView] = useState<{ canvas: [HTMLCanvasElement, HTMLCanvasElement] | null; tick: number }>({ canvas: null, tick: 0 });
  const onEgoDrawn = useCallback((l: HTMLCanvasElement, r: HTMLCanvasElement) => setEgoView((p) => ({ canvas: [l, r], tick: p.tick + 1 })), []);
  const notify = useCallback((m: string) => { setToast(m); setTimeout(() => setToast((t) => (t === m ? '' : t)), 6000); }, []);

  const openEntry = async (p: PairEntry, ask = true) => {
    if (ask && session.dirty && !window.confirm('This alignment has not been exported yet. Switch to another take anyway?')) return;
    const find = (r: TakeRef | null) => (r ? state.current.lib.find((x) => x.id === r.id) ?? null : null);
    const t = find(p.tracin), e = find(p.ego);
    setCurrent(keyOf(p)); state.current.current = keyOf(p);
    try {
      // both takes are read first and put on screen together: the pair that was open stays whole until then
      await session.openPair(t ? { name: t.name, files: t.files } : null, e ? { name: e.name, files: e.files } : null);
    } catch (err) { session.status = ''; notify(`${(t ?? e)?.name}: ${(err as Error).message}`); }
  };
  /** Add take folders to the library; pairs are worked out again and the right one is put on screen. */
  const addFolders = async (folders: Map<string, FolderFiles>) => {
    const items = await classify(folders, ++batchNo.current);
    if (!items.length) { notify('No TRACIN take (slots.idx) or EGO take (video_live_*.mp4) found there.'); return; }
    const next = [...state.current.lib.filter((p) => !items.some((i) => i.id === p.id)), ...items];
    // the pairs on the list so far that rest on nothing but being alone together are kept
    const kept: Record<string, string> = {};
    for (const p of pairTakes(state.current.lib, state.current.manual, 60, state.current.kept)) if (p.how === 'only' && p.tracin && p.ego) kept[p.tracin.id] = p.ego.id;
    state.current.lib = next; setLib(next);
    state.current.kept = kept; setKept(kept);
    const all = listed(next, state.current.manual, kept);
    // show what was just opened (with its partner, which may be the take already on screen)
    const isNew = (p: PairEntry) => items.some((i) => i.id === p.tracin?.id || i.id === p.ego?.id);
    const first = WEB && FIRST ? all.find((p) => pathOf(p).split('/').includes(FIRST)) : undefined;
    const target = first ?? all.find(isNew) ?? all[0];
    await openEntry(target, keyOf(target) !== state.current.current);
    const pairs = all.filter((p) => p.tracin && p.ego).length;
    notify(`Added ${items.length} take${items.length > 1 ? 's' : ''} · ${pairs} pair${pairs === 1 ? '' : 's'} in the list`);
  };
  const onPick = async (list: FileList | null) => { if (list?.length) await addFolders(groupByFolder(Array.from(list))); };
  const onDrop = async (e: React.DragEvent) => {
    if (WEB) return;
    e.preventDefault(); setDropping(false);
    const folders = await foldersOfDrop(e.dataTransfer.items);
    if (folders.size) await addFolders(folders);
  };
  /** Pair the open TRACIN take with an EGO take by hand ('' = back to automatic). */
  const pairWith = async (egoId: string) => {
    const tid = state.current.current.split('|')[0];
    if (!tid) return;
    const m = { ...state.current.manual };
    for (const k of Object.keys(m)) if (m[k] === egoId) delete m[k];
    if (egoId) m[tid] = egoId; else delete m[tid];
    state.current.manual = m; setManual(m);
    const p = pairTakes(state.current.lib, m, 60, state.current.kept).find((x) => x.tracin?.id === tid);
    if (p) await openEntry(p);
  };
  useEffect(() => { pick.current?.setAttribute('webkitdirectory', ''); }, []);

  // Development aid: ?ego=/sample-data/ego/<take> loads an EGO take served by the dev server.
  useEffect(() => {
    // ?tracin=/@fs/C:/path/to/take does the same for a TRACIN take.
    const q = new URLSearchParams(location.search);
    // Either parameter may be given more than once: several recordings are then in the list, as after opening
    // a folder that holds many.
    const urls = q.getAll('ego'), turls = q.getAll('tracin');
    if (!import.meta.env.DEV || (!urls.length && !turls.length)) return;
    (window as any).__session = session;
    const grabInto = (base: string, files: FolderFiles) => async (n: string) => {
      const r = await fetch(`${base}/${n}`);
      if (r.ok && !(r.headers.get('content-type') ?? '').includes('text/html')) files.set(n, new File([await r.blob()], n));
      return files.has(n);
    };
    // the take folder and the folder it lies in, as a folder picked by hand would give them
    const lastTwo = (u: string) => u.replace(/\/$/, '').split('/').slice(-2).join('/');
    (async () => {
      const folders = new Map<string, FolderFiles>();
      for (const turl of turls) {
        const files: FolderFiles = new Map(), grab = grabInto(turl, files);
        for (const n of ['take.json', 'take.start.json', 'slots.idx', 'chunks.idx', 'motion.bin.zst', 'motion_offline.bin.zst', 'overlay.bin.zst', 'points.bin.zst', 'video.mp4']) await grab(n);
        folders.set(lastTwo(turl), files);
      }
      for (const url of urls) {
        const files: FolderFiles = new Map(), grab = grabInto(url, files);
        for (const n of ['metadata.json', 'calibration.json', 'frame_map.csv', 'encode_gaps.json', ...['left', 'right'].flatMap((h) => [`glove_${h}.bin`, `glove_${h}.timing.csv`, `glove_${h}.anchors.csv`])]) await grab(n);
        for (let k = 0; k < 500; k++) if (!(await grab(`video_live_${String(k).padStart(4, '0')}.mp4`))) break;
        folders.set(lastTwo(url), files);
      }
      await addFolders(folders);
    })();
  }, []);

  // Sample recordings on a web server: the web build names their address (VITE_DATA_URL), and `?data=<address>`
  // names another. They are listed like takes opened from a folder, and read in parts as they are looked at.
  const [samples, setSamples] = useState<'loading' | 'failed' | null>(() => (sampleBase() ? 'loading' : null));
  useEffect(() => {
    const base = sampleBase();
    if (!base) return;
    (async () => {
      try {
        const { folders } = await remoteFolders(base);
        await addFolders(folders);
        setSamples(null);
      } catch (err) { setSamples('failed'); notify((err as Error).message); }
    })();
  }, []);

  // remember the 180 degree setting per device: the camera does not write it into the take
  const E = session.ego;
  const rotationKey = E?.deviceId ? `rot180:${E.deviceId}` : null;
  useLayoutEffect(() => {
    try { setRotate(rotationKey !== null && localStorage.getItem(rotationKey) === '1'); }
    catch { setRotate(false); }
  }, [E, rotationKey]);
  const toggleRotate = () => {
    const next = !rotate;
    setRotate(next);
    if (rotationKey) { try { localStorage.setItem(rotationKey, next ? '1' : '0'); } catch { /* storage unavailable */ } }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      if (e.defaultPrevented || el?.closest('input, select, textarea, [contenteditable="true"]')) return;
      if (e.code === 'Space' && el?.closest('button, [role="button"], [role="checkbox"]')) return;
      const big = e.shiftKey ? 10 : 1;
      let used = true;
      switch (e.code) { // e.code is independent of the Korean/English input state
        case 'Space': session.toggle(); break;
        case 'ArrowLeft': e.ctrlKey ? session.jump(-1) : session.step(-big); break;
        case 'ArrowRight': e.ctrlKey ? session.jump(1) : session.step(big); break;
        case 'Home': session.seek(session.overlap?.[0] ?? session.range[0]); break;
        case 'End': session.seek((session.overlap?.[1] ?? session.range[1]) - PT); break;
        case 'BracketLeft': session.stepEgoOnly(big); break;
        case 'BracketRight': session.stepEgoOnly(-big); break;
        case 'KeyI': if (!e.ctrlKey && !WEB) { session.pause(); session.setIn(); } else used = false; break;
        case 'KeyO': if (!e.ctrlKey && !WEB) { session.pause(); session.setOut(); } else used = false; break;
        case 'KeyZ': if (e.ctrlKey) session.undo(); else used = false; break;
        case 'KeyY': if (e.ctrlKey) session.redo(); else used = false; break;
        default: used = false;
      }
      if (used) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    const onLeave = (e: BeforeUnloadEvent) => { if (session.dirty) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', onLeave);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('beforeunload', onLeave); };
  }, [session, notify]);

  const idx = entries.findIndex((p) => keyOf(p) === current), cur = idx >= 0 ? entries[idx] : null;
  const egoChoices = cur?.tracin ? lib.filter((x) => x.kind === 'ego' && isAlignedExport(x.name) === isAlignedExport(cur.tracin!.name)) : [];
  const exported = (p: PairEntry) => !!p.tracin && lib.some((x) => x.kind === 'tracin' && x.name === `${p.tracin!.name}_aligned`);
  const entryLabel = (p: PairEntry) => {
    // the folder the takes lie in comes first: that is the name people know the recording by
    const one = p.tracin ?? p.ego!, stampOrName = one.startMs != null ? stamp(one.startMs) : one.name;
    const when = one.parent ? `${one.parent} · ${stampOrName}` : stampOrName;
    if (!p.tracin || !p.ego) return `${when} · ${p.tracin ? 'TRACIN' : 'EGO'} only`;
    const tail = isAlignedExport(one.name) ? ' · aligned export' : exported(p) ? ' · ✓ exported' : '';
    return `${when} · TRACIN + EGO${p.deltaSec != null ? ` (${gap(p.deltaSec)})` : ''}${p.how === 'manual' ? ' · manual' : ''}${tail}`;
  };
  const v = session.view;
  const T = session.tracin;
  const pc = useMemo(() => T ? presenceCounts(T.slots) : null, [T]);
  // frames the camera reports as dropped; null when the take does not say
  const egoMissing: number | null = E?.metadata?.dropped_frames ?? E?.encodeGaps?.frames_dropped ?? null;
  // slots without a pose and slots where the tracker lost the person: what an editor checks first
  const tq = useMemo(() => {
    if (!T) return null;
    let noPose = 0, lost = 0;
    for (let i = 0; i < T.slotCount; i++) { if (!T.hasPose(i)) noPose++; if (T.slots.flags[i] & FLAGS.PersonLost) lost++; }
    return { noPose, lost };
  }, [T]);

  const split = !!T?.offline && showOffline;
  const scene3d = { session, slot: v.slot, viewMode, sync: viewSync, zoom: scale, showPoints: layers.points, showCharacter: layers.character, showEgo: layers.ego, egoCanvas: E ? egoView.canvas : null, egoFrame: v.egoFrame, egoTick: egoView.tick };
  const picture = (which: 'online' | 'offline', setCanvas: (canvas: HTMLCanvasElement | null) => void) => {
    const label = `${pictureBig ? 'Shrink' : 'Enlarge'} ${split ? `${which} ` : ''}TRACIN video`;
    return (
      <Button variant="ghost" className={`picture block h-auto p-0 ${pictureBig ? 'big' : ''}`}
        onClick={() => setPictureBig((big) => !big)} title={label} aria-label={label}>
        <canvas ref={setCanvas} />
        <span className="picture-toggle" aria-hidden="true">{pictureBig ? <Minimize2 /> : <Maximize2 />}</span>
      </Button>
    );
  };
  const G = session.glove;
  const egoPanel = E && <EgoStereo session={session} frame={v.egoFrame} rotate={rotate} onDrawn={onEgoDrawn} hands={showHands && v.egoFrame >= 0 ? session.hands?.frames[v.egoFrame] ?? null : null} slot={v.slot} takeFingers={takeFingers}
    tools={<LayerToggle label="Rotate 180°" checked={rotate} onChange={toggleRotate} />} />;
  const gloveRow = E ? (G ? (['left', 'right'] as const).map((h) => (G.hands[h] ? `${h === 'left' ? 'L' : 'R'} ${G.hands[h]!.count} packets · ${G.hands[h]!.hz.toFixed(0)} Hz` : null)).filter(Boolean).join(' · ') : 'None') : '–';
  const toggleLayer = (layer: keyof typeof layers) => setLayers((previous) => ({ ...previous, [layer]: !previous[layer] }));
  const openFolder = () => pick.current?.click();
  const hasRecording = !!(T || E);
  // true while a take is being read: the session says what it is doing in `status`
  const reading = !!session.status;
  const readingRef = useRef(reading);
  readingRef.current = reading;
  const measureInspector = useRef<() => void>(() => {});
  useEffect(() => { if (!reading) measureInspector.current(); }, [reading]);

  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    const inspector = inspectorRef.current;
    const content = inspectorContentRef.current;
    if (!workspace || !inspector || !content || !hasRecording) {
      setInspectorMinimumHeight(0);
      window.viewerWindow?.setInspectorMinimumHeight(0);
      return;
    }

    let lastHeight = 0;
    const measure = () => {
      if (readingRef.current) return; // measured again when the take has arrived (see below)
      // Leave 16 px below the last card, with 2 px for rounded DOM measurements.
      const requiredHeight = workspace.offsetHeight - inspector.offsetHeight + content.scrollHeight + 18;
      if (requiredHeight === lastHeight) return;
      lastHeight = requiredHeight;
      setInspectorMinimumHeight(requiredHeight);
      window.viewerWindow?.setInspectorMinimumHeight(requiredHeight);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    observer.observe(inspector);
    observer.observe(content);
    measure();
    measureInspector.current = measure;
    return () => observer.disconnect();
  }, [hasRecording]);

  return (
    <div className="stage" style={{ width, height }}>
      <div ref={workspaceRef} className={`app ${dropping ? 'dropping' : ''}`} style={{ width: width / scale, height: height / scale, transform: `scale(${scale})` }}
        onDragOver={(e) => { if (!WEB && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDropping(true); } }}
        onDragLeave={(e) => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDropping(false); }} onDrop={onDrop}>
        <header className="workspace-header">
          <div className="workspace-brand">
            <img className="workspace-mark" src={movinMark} alt="" />
            <h1>MOVIN × 6thSense Viewer</h1>
          </div>
          <input ref={pick} type="file" multiple hidden onChange={(e) => { onPick(e.target.files); e.target.value = ''; }} />
          {entries.length > 0 && <>
            <div className="workspace-picker" role="group" aria-label="Recording navigation">
              <Button variant="ghost" size="icon" disabled={idx <= 0} onClick={() => openEntry(entries[idx - 1])} title="Previous in the list" aria-label="Previous recording"><ChevronLeft /></Button>
              <NativeSelect className="takes min-w-0" aria-label="Recording" value={current} onChange={(e) => { const p = entries.find((x) => keyOf(x) === e.target.value); if (p) openEntry(p); }}>
                {entries.map((p) => <NativeSelectOption key={keyOf(p)} value={keyOf(p)}>{entryLabel(p)}</NativeSelectOption>)}
              </NativeSelect>
              <Button variant="ghost" size="icon" disabled={idx < 0 || idx >= entries.length - 1} onClick={() => openEntry(entries[idx + 1])} title="Next in the list" aria-label="Next recording"><ChevronRight /></Button>
              <span className="muted whitespace-nowrap tabular-nums" aria-label={`Recording ${idx + 1} of ${entries.length}`}>{idx + 1} / {entries.length}</span>
            </div>
            {cur?.tracin && egoChoices.length > 0 && (egoChoices.length > 1 || !cur.ego) && (
              <div className="workspace-pairing muted">
                <label htmlFor="ego-match" className="whitespace-nowrap">EGO match</label>
                <NativeSelect id="ego-match" value={cur.how === 'manual' ? cur.ego!.id : ''} onChange={(e) => pairWith(e.target.value)} title="Choose the EGO take for this TRACIN take by hand">
                  <NativeSelectOption value="">{cur.how === 'manual' ? 'Automatic' : cur.ego ? `Auto · ${cur.ego.name}` : 'No match'}</NativeSelectOption>
                  {egoChoices.map((x) => <NativeSelectOption key={x.id} value={x.id}>{x.name}</NativeSelectOption>)}
                </NativeSelect>
              </div>
            )}
          </>}
          <span className="muted status" role="status" title={session.status}>{session.status}</span>
          {WEB ? datasetLink('workspace-open') : hasRecording && <Button className="workspace-open" variant="outline" onClick={openFolder}><FolderOpen data-icon="inline-start" />Open folder</Button>}
        </header>

        {!hasRecording && samples === 'loading' ? (
          // the web page opens with its samples: nothing is asked of the visitor until they are on screen
          <main className="empty" aria-labelledby="intake-title">
            <Card className="intake-card text-center">
              <CardHeader>
                <div className="intake-icon" aria-hidden="true"><Loader2 className="animate-spin" /></div>
                <CardTitle><h2 id="intake-title">Loading the sample recordings</h2></CardTitle>
                <CardDescription role="status">{session.status || 'Reading the list of recordings…'}</CardDescription>
              </CardHeader>
            </Card>
          </main>
        ) : !hasRecording && WEB ? (
          <main className="empty" aria-labelledby="intake-title">
            <Card className="intake-card text-center">
              <CardHeader>
                <CardTitle><h2 id="intake-title">The sample recordings could not be loaded</h2></CardTitle>
                <CardDescription role="status">Reload the page to try again.</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col items-center">
                <Button size="lg" className="h-9 gap-2 px-4 text-sm" onClick={() => location.reload()}>Reload</Button>
              </CardContent>
            </Card>
          </main>
        ) : !hasRecording ? (
          <main className="empty" aria-labelledby="intake-title">
            <Card className="intake-card text-center">
              <CardHeader>
                <div className="intake-icon" aria-hidden="true"><FolderOpen /></div>
                <CardTitle><h2 id="intake-title">Open a recording</h2></CardTitle>
                <CardDescription>Load a TRACIN or 6thSense EGO take, or open a folder containing both.</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col items-center">
                <Button size="lg" className="h-9 gap-2 px-4 text-sm" onClick={openFolder}><FolderOpen data-icon="inline-start" />Open folder</Button>
                <p className="intake-hint">or drop a folder here</p>
              </CardContent>
            </Card>
          </main>
        ) : (
          <main className="workspace-main">
            {reading && (
              // another recording is on its way: the one on screen stays, dimmed, until the new one has been read
              <div className="loading-veil" role="status" aria-live="polite">
                <div className="loading-card">
                  <Loader2 className="animate-spin" aria-hidden="true" />
                  <div>
                    <strong>Loading the recording</strong>
                    <span>{session.status}</span>
                  </div>
                </div>
              </div>
            )}
            <div className="views">
              {/* A take that is being read keeps its panel, empty: the entry on screen says which takes are coming.
                  Otherwise the other panel would fill the space and jump back when the take arrives. */}
              <section className={`quad ${(T || cur?.tracin) && (E || cur?.ego) ? 'paired' : ''}`} aria-label="Recording views">
                {!T && cur?.tracin && <Card size="sm" className="panel scene" aria-busy="true"><CardHeader className="panel-title"><CardTitle className="flex items-center gap-1.5"><Box className="size-3.5 text-muted-foreground" aria-hidden="true" /><h2>TRACIN</h2></CardTitle></CardHeader></Card>}
                {T && <Card size="sm" className="panel scene">
                  <CardHeader className="panel-title" title={T.name}>
                    <CardTitle className="flex items-center gap-1.5"><Box className="size-3.5 text-muted-foreground" aria-hidden="true" /><h2>TRACIN</h2></CardTitle>
                    <span className="num frame-readout" title={v.slot >= 0 ? `slot_seq ${T.slots.firstSlotSeq + v.slot} · sample ${v.sample >= 0 ? v.sample : 'none'}` : ''}>Frame {v.slot >= 0 ? v.slot : '–'}</span>
                    <div className="scene-mode" role="group" aria-label="3D camera">
                      <Button size="sm" variant={viewMode === 'ego' ? 'secondary' : 'ghost'} aria-pressed={viewMode === 'ego'} onClick={() => setViewMode('ego')}
                        title="Follow the EGO camera from behind. Use the wheel to change the distance.">EGO view</Button>
                      <Button size="sm" variant={viewMode === 'free' ? 'secondary' : 'ghost'} aria-pressed={viewMode === 'free'} onClick={() => setViewMode('free')} title="Orbit freely with the mouse">Free view</Button>
                    </div>
                    <div className="tools" role="group" aria-label="TRACIN layers">
                      <LayerToggle label="Skeleton" checked={layers.skeleton} onChange={() => toggleLayer('skeleton')} />
                      <LayerToggle label="Contour" checked={layers.contour} onChange={() => toggleLayer('contour')} />
                      <LayerToggle label="Keypoints" checked={layers.keypoints} onChange={() => toggleLayer('keypoints')} />
                      <span className="sep" aria-hidden="true" />
                      <LayerToggle label="Character" checked={layers.character} onChange={() => toggleLayer('character')} title="Show the motion on the MOVIN character with the recorded person's bone lengths" />
                      <LayerToggle label="Points" checked={layers.points} onChange={() => toggleLayer('points')} />
                      {E && <LayerToggle label="EGO" checked={layers.ego} onChange={() => toggleLayer('ego')} title="Show the EGO camera and its pictures on the head" />}
                    </div>
                  </CardHeader>
                  <div className={`scene-views ${split ? 'two' : ''}`}>
                    <div className="scene-cell" key="online"><Scene3D {...scene3d} which="online" label={split ? 'Online' : undefined} />{picture('online', setPictureOnline)}</div>
                    {split && <div className="scene-cell" key="offline"><Scene3D {...scene3d} which="offline" label="Offline" />{picture('offline', setPictureOffline)}</div>}
                  </div>
                  <TracinPictures session={session} slot={v.slot} sample={v.sample} layers={layers} size={`${pictureBig}${split}${width / scale}`} targets={[{ which: 'online', canvas: pictureOnline }, { which: 'offline', canvas: split ? pictureOffline : null }]} />
                </Card>}
                {E && !G && egoPanel}
                {/* gloves recorded with the EGO take: their pressure sits beside its pictures */}
                {E && G && <div className="ego-row">{egoPanel}<GlovePanel session={session} frame={v.egoFrame} /></div>}
                {!E && cur?.ego && <Card size="sm" className="panel video ego" aria-busy="true"><CardHeader className="panel-title"><CardTitle><h2>EGO stereo</h2></CardTitle></CardHeader></Card>}
              </section>
              <aside ref={inspectorRef} className="side" aria-labelledby="inspector-title">
                <div ref={inspectorContentRef} className="inspector-content">
                  <h2 id="inspector-title" className="workspace-sidebar-title">Inspector</h2>
                  {/* Keep metadata panels in place while the selected take is loading. */}
                  {(T || cur?.tracin) && <Card size="sm" className="panel info">
                    <CardHeader className="panel-title"><CardTitle><h3>TRACIN recording</h3></CardTitle></CardHeader>
                    <CardContent>
                      <table className="kv"><tbody>
                        <tr><th scope="row">File</th><td>{T ? `${T.name}${T.complete ? '' : ' (unfinished)'}` : cur!.tracin!.name}</td></tr>
                        <tr><th scope="row">Device</th><td>{T ? `${T.meta?.app?.name ?? '–'} ${T.meta?.app?.version ?? ''}` : '–'}</td></tr>
                        <tr><th scope="row">Recorded</th><td>{T?.meta?.started_at ? stamp(Date.parse(T.meta.started_at)) : '–'}</td></tr>
                        <tr><th scope="row">Length</th><td>{T ? `${T.slotCount} frames · ${T.duration.toFixed(2)} s` : '–'}</td></tr>
                        <tr><th scope="row">Frame rate</th><td>60 fps</td></tr>
                        <tr><th scope="row">Missing</th><td className={T && (pc!.image < T.slotCount || tq!.noPose) ? 'warn' : ''}>{T ? `Video ${T.slotCount - pc!.image} · Pose ${tq!.noPose}` : '–'}</td></tr>
                      </tbody></table>
                    </CardContent>
                  </Card>}
                  {(T || cur?.tracin) && <MotionPanel take={T} showOffline={showOffline} onShowOffline={setShowOffline} />}
                  {(E || cur?.ego) && <Card size="sm" className="panel info">
                    <CardHeader className="panel-title"><CardTitle><h3>EGO recording</h3></CardTitle></CardHeader>
                    <CardContent>
                      <table className="kv"><tbody>
                        <tr><th scope="row">File</th><td>{E ? E.name : cur!.ego!.name}</td></tr>
                        <tr><th scope="row">Device</th><td>{E ? `${E.deviceId ?? '–'} · fw ${E.metadata?.fw ?? '–'}` : '–'}</td></tr>
                        <tr><th scope="row">Recorded</th><td>{E?.metadata?.start_time ? stamp(Date.parse(E.metadata.start_time)) : '–'}</td></tr>
                        <tr><th scope="row">Length</th><td>{E ? `${E.frameCount} frames · ${E.duration.toFixed(2)} s` : '–'}</td></tr>
                        <tr><th scope="row">Frame rate</th><td>{E ? `${(1 / E.period).toFixed(2)} fps` : '–'}</td></tr>
                        <tr><th scope="row">Missing</th><td className={egoMissing ? 'warn' : ''}>{E ? `Frames ${egoMissing ?? '–'}${E.metadata?.truncated ? ' · truncated' : ''}` : '–'}</td></tr>
                        <tr><th scope="row">Gloves</th><td>{gloveRow}</td></tr>
                      </tbody></table>
                    </CardContent>
                  </Card>}
                  {E && HANDS && <HandsPanel session={session} flip={rotate} show={showHands} onShow={setShowHands} takeFingers={takeFingers} onTakeFingers={setTakeFingers} notify={notify} />}
                  <Notices session={session} />
                  {!WEB && <AlignPanel session={session} notify={notify} />}
                </div>
              </aside>
            </div>
            <Card size="sm" className="timeline-panel" role="region" aria-label="Timeline">
              <div className="transport">
                <div className="transport-playback" role="group" aria-label="Playback">
                  <Button variant="outline" size="icon" onClick={() => session.step(-1)} title="Previous frame, both (←, Shift: 10 frames)" aria-label="Previous frame"><SkipBack /></Button>
                  <Button className="min-w-18" onClick={() => session.toggle()} title="Space">{session.playing ? <Pause data-icon="inline-start" /> : <Play data-icon="inline-start" />}{session.playing ? 'Pause' : 'Play'}</Button>
                  <Button variant="outline" size="icon" onClick={() => session.step(1)} title="Next frame, both (→, Shift: 10 frames)" aria-label="Next frame"><SkipForward /></Button>
                  <NativeSelect aria-label="Playback speed" value={session.rate} onChange={(e) => { session.rate = Number(e.target.value); session.seek(session.t); }}>
                    {[0.1, 0.25, 0.5, 1, 2].map((r) => <NativeSelectOption key={r} value={r}>{r}×</NativeSelectOption>)}
                  </NativeSelect>
                  <span className="time"><span className="sr-only">Playhead time </span>{session.t.toFixed(2)} s</span>
                </div>
                {!WEB && <div className="trim" role="group" aria-label="Export trim">
                  <span className="muted">Trim</span>
                  <Button variant="outline" size="sm" onClick={() => session.setIn()} title="Start of the part to export, at the playhead (I)">In <kbd aria-hidden="true">I</kbd></Button>
                  <span className="time">{session.cutIn != null ? `${session.cutIn.toFixed(2)} s` : 'Start'}</span>
                  <span className="muted" aria-hidden="true">–</span>
                  <span className="time">{session.cutOut != null ? `${session.cutOut.toFixed(2)} s` : 'End'}</span>
                  <Button variant="outline" size="sm" onClick={() => session.setOut()} title="End of the part to export, at the playhead; the frame shown is kept (O)">Out <kbd aria-hidden="true">O</kbd></Button>
                  <Button variant="ghost" size="sm" disabled={!session.hasCut} onClick={() => session.clearCut()} title="Export the whole take again">Clear</Button>
                </div>}
              </div>
              <Timeline session={session} version={version} />
            </Card>
          </main>
        )}
        {toast && <div className="toast flex items-center gap-2" role="status">{toast}<Button variant="ghost" size="icon-xs" onClick={() => setToast('')} aria-label="Dismiss notification"><X /></Button></div>}
      </div>
    </div>
  );
}
