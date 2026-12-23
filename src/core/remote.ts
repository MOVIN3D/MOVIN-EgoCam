// Takes that lie on a web server instead of on the disk: a file there is read in parts, with HTTP Range
// requests, so that a take opens without its videos and point clouds being downloaded first.
import { FolderFiles } from './io';

/** The list of take folders a server offers (manifest.json beside them; written by tools/make_manifest.mjs). */
export interface RemoteManifest {
  schema: string;
  /** shown above the list of recordings */
  title?: string;
  /** take folder (path below the manifest, forward slashes) -> its files */
  folders: Record<string, { name: string; size: number }[]>;
}
export const MANIFEST_SCHEMA = 'movin.sample_manifest/1';

/** Bytes are fetched in blocks of this size, so that neighbouring video frames come with one request. */
const BLOCK = 2 << 20;
/** Blocks kept per file. Playback runs forward, so a few are enough; the point cloud of one take can be 250 MB. */
const KEEP = 24;
/**
 * Blocks fetched ahead of a file that is read forward (a video being played, a point cloud). A request takes a
 * few hundred milliseconds before its first byte arrives, whatever its size, so a player that asked for each
 * block only when it reached it would stand still once per block. Fetched ahead, and several at a time, the
 * blocks are there when the player gets to them.
 */
const AHEAD = 4;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * A file on a server, with the part of the `File` interface the readers use (size, name, slice, arrayBuffer,
 * text). Reads are served from blocks fetched with Range requests; a server that answers a Range request with
 * the whole file (200) is read once and kept whole.
 */
export class RemoteFile {
  readonly lastModified = 0;
  readonly type = '';
  readonly webkitRelativePath = '';
  private blocks = new Map<number, Promise<Uint8Array>>();
  private whole: Promise<Uint8Array> | null = null;
  /** the last block the read before this one touched: a read that goes on from there is reading forward */
  private lastBlock = -2;

  constructor(readonly url: string, readonly name: string, readonly size: number, private fetcher: Fetch = (u, i) => fetch(u, i)) {}

  private async request(from: number, to: number): Promise<Uint8Array> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 300 * attempt));
      try {
        const r = await this.fetcher(this.url, { headers: { Range: `bytes=${from}-${to - 1}` } });
        if (r.status === 206) return new Uint8Array(await r.arrayBuffer());
        if (r.status === 200) { // no Range support: this is the whole file
          const all = new Uint8Array(await r.arrayBuffer());
          this.whole = Promise.resolve(all);
          return all.subarray(from, to);
        }
        lastError = new Error(`${this.name}: the server answered ${r.status}`);
        if (r.status >= 400 && r.status < 500 && r.status !== 429) break; // asking again will not help
      } catch (e) { lastError = e; }
    }
    throw lastError instanceof Error ? lastError : new Error(`${this.name}: could not be read`);
  }
  private block(k: number): Promise<Uint8Array> {
    let p = this.blocks.get(k);
    if (p) { this.blocks.delete(k); this.blocks.set(k, p); return p; } // most recently used last
    p = this.request(k * BLOCK, Math.min(this.size, (k + 1) * BLOCK));
    this.blocks.set(k, p);
    p.catch(() => { if (this.blocks.get(k) === p) this.blocks.delete(k); }); // a failed block is asked for again
    while (this.blocks.size > KEEP) this.blocks.delete(this.blocks.keys().next().value as number);
    return p;
  }

  async read(from: number, to: number): Promise<Uint8Array> {
    from = Math.max(0, Math.min(this.size, from)); to = Math.max(from, Math.min(this.size, to));
    const out = new Uint8Array(to - from);
    if (to === from) return out;
    if (this.whole) { out.set((await this.whole).subarray(from, to)); return out; }
    const first = Math.floor(from / BLOCK), last = Math.floor((to - 1) / BLOCK);
    // a read far larger than what is kept (a whole file for an export) is one request of its own
    if (last - first + 1 > KEEP / 2) { out.set(await this.request(from, to)); return out; }
    const wanted = Array.from({ length: last - first + 1 }, (_, i) => this.block(first + i));
    if (first === this.lastBlock || first === this.lastBlock + 1) {
      const end = Math.min(Math.ceil(this.size / BLOCK) - 1, last + AHEAD);
      for (let k = last + 1; k <= end; k++) void this.block(k);
    }
    this.lastBlock = last;
    const parts = await Promise.all(wanted);
    const whole = await (this.whole as Promise<Uint8Array> | null); // set meanwhile by a server without ranges
    if (whole) { out.set(whole.subarray(from, to)); return out; }
    parts.forEach((b, i) => {
      const start = (first + i) * BLOCK, a = Math.max(from, start), z = Math.min(to, start + b.length);
      if (z > a) out.set(b.subarray(a - start, z - start), a - from);
    });
    return out;
  }

  slice(start = 0, end = this.size): { size: number; arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> } {
    const a = Math.max(0, Math.min(this.size, start)), z = Math.max(a, Math.min(this.size, end));
    const bytes = () => this.read(a, z);
    return { size: z - a, arrayBuffer: async () => (await bytes()).buffer as ArrayBuffer, text: async () => new TextDecoder().decode(await bytes()) };
  }
  arrayBuffer(): Promise<ArrayBuffer> { return this.slice().arrayBuffer(); }
  text(): Promise<string> { return this.slice().text(); }
}

/** `base` without a trailing slash, and the path below it with every part escaped. */
const join = (base: string, path: string) => `${base.replace(/\/+$/, '')}/${path.split('/').map(encodeURIComponent).join('/')}`;

/** The take folders a server offers at `base`, as a folder picked by hand would give them. */
export async function remoteFolders(base: string, fetcher: Fetch = (u, i) => fetch(u, i)): Promise<{ title: string | null; folders: Map<string, FolderFiles> }> {
  const r = await fetcher(join(base, 'manifest.json'));
  if (!r.ok) throw new Error(`The list of sample recordings could not be read (${r.status}).`);
  const m = (await r.json()) as RemoteManifest;
  if (typeof m?.schema !== 'string' || !m.schema.startsWith('movin.sample_manifest/') || !m.folders) throw new Error('The list of sample recordings is not in a known format.');
  const folders = new Map<string, FolderFiles>();
  for (const [folder, files] of Object.entries(m.folders)) {
    const map: FolderFiles = new Map();
    for (const f of files) map.set(f.name, new RemoteFile(join(base, `${folder}/${f.name}`), f.name, f.size, fetcher) as unknown as File);
    folders.set(folder, map);
  }
  return { title: m.title ?? null, folders };
}
