import { describe, expect, it } from 'vitest';
import { fileSource } from '../src/core/io';
import { RemoteFile, remoteFolders } from '../src/core/remote';

/** A server holding `files`, that counts its requests. `ranges` off: it answers every request with the whole file. */
function server(files: Record<string, Uint8Array>, ranges = true) {
  const log: string[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    const body = files[decodeURIComponent(url)];
    const range = /bytes=(\d+)-(\d+)/.exec(((init?.headers ?? {}) as Record<string, string>).Range ?? '');
    log.push(`${url} ${range ? range[0] : ''}`.trim());
    if (!body) return new Response(null, { status: 404 });
    if (range && ranges) return new Response(body.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 });
    return new Response(body.slice(), { status: 200 });
  };
  return { log, fetcher };
}
const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 8)) & 255);

describe('a file read from a server in parts', () => {
  const data = bytes(5 * (2 << 20) + 1234); // a little over five blocks

  it('gives the bytes asked for, across block borders and at the end of the file', async () => {
    const s = server({ 'http://h/v.mp4': data });
    const f = new RemoteFile('http://h/v.mp4', 'v.mp4', data.length, s.fetcher);
    for (const [a, z] of [[0, 10], [(2 << 20) - 5, (2 << 20) + 5], [data.length - 100, data.length], [data.length - 10, data.length + 50], [3_000_000, 9_000_000]])
      expect(Array.from(await f.read(a, z))).toEqual(Array.from(data.subarray(a, Math.min(z, data.length))));
    expect((await f.read(100, 100)).length).toBe(0);
  });
  it('asks for a block once, however many reads fall into it', async () => {
    const s = server({ 'http://h/v.mp4': data });
    const f = new RemoteFile('http://h/v.mp4', 'v.mp4', data.length, s.fetcher);
    await Promise.all([f.read(0, 100), f.read(5000, 6000), f.read(100_000, 200_000)]);
    await f.read(50, 60);
    expect(s.log.filter((l) => l.endsWith('bytes=0-2097151')).length).toBe(1);
  });
  it('fetches ahead of a file that is read forward, and not of one that is read here and there', async () => {
    const s = server({ 'http://h/v.mp4': data });
    const f = new RemoteFile('http://h/v.mp4', 'v.mp4', data.length, s.fetcher);
    await f.read(data.length - 50, data.length); // the index at the end of a video
    await f.read(100, 200);
    expect(s.log.length).toBe(2);
    await f.read(200, 300); // going on from where the last read was
    await new Promise((r) => setTimeout(r, 0));
    expect(s.log.map((l) => l.split('bytes=')[1]).slice(2)).toEqual(['2097152-4194303', '4194304-6291455', '6291456-8388607', '8388608-10485759']);
    const before = s.log.length;
    expect(Array.from(await f.read((2 << 20) + 5, (2 << 20) + 15))).toEqual(Array.from(data.subarray((2 << 20) + 5, (2 << 20) + 15)));
    await new Promise((r) => setTimeout(r, 0));
    expect(s.log.slice(before)).toEqual([]); // the block read came from the ones fetched ahead, and the last block of the file was there already
  });
  it('works as the File the readers expect', async () => {
    const s = server({ 'http://h/a.json': new TextEncoder().encode('{"a":1}') });
    const f = new RemoteFile('http://h/a.json', 'a.json', 7, s.fetcher);
    expect(JSON.parse(await f.text())).toEqual({ a: 1 });
    expect(Array.from(await fileSource(f as unknown as File).read(1, 3))).toEqual([0x22, 0x61, 0x22]);
  });
  it('reads from a server that does not do ranges', async () => {
    const s = server({ 'http://h/v.mp4': data }, false);
    const f = new RemoteFile('http://h/v.mp4', 'v.mp4', data.length, s.fetcher);
    expect(Array.from(await f.read(4_000_000, 4_000_010))).toEqual(Array.from(data.subarray(4_000_000, 4_000_010)));
    await f.read(10, 20);
    expect(s.log.length).toBe(1); // the whole file was kept
  });
  it('says so when the file is not there', async () => {
    const f = new RemoteFile('http://h/none', 'none', 10, server({}).fetcher);
    await expect(f.read(0, 10)).rejects.toThrow('404');
  });
});

describe('the list of recordings on a server', () => {
  it('becomes take folders with files that are read from the server', async () => {
    const manifest = { schema: 'movin.sample_manifest/1', folders: { 'T1 box/R1_20261201_195623_aligned': [{ name: 'slots.idx', size: 4 }], 'T1 box/ego_20261201_195626_1690CC_aligned': [{ name: 'video_live_0000.mp4', size: 3 }] } };
    const s = server({ 'http://h/data/manifest.json': new TextEncoder().encode(JSON.stringify(manifest)), 'http://h/data/T1 box/R1_20261201_195623_aligned/slots.idx': Uint8Array.of(1, 2, 3, 4) });
    const { folders } = await remoteFolders('http://h/data/', s.fetcher);
    expect([...folders.keys()]).toEqual(['T1 box/R1_20261201_195623_aligned', 'T1 box/ego_20261201_195626_1690CC_aligned']);
    const f = folders.get('T1 box/R1_20261201_195623_aligned')!.get('slots.idx')!;
    expect(f.size).toBe(4);
    expect(Array.from(new Uint8Array(await f.arrayBuffer()))).toEqual([1, 2, 3, 4]);
    expect(s.log[1]).toContain('T1%20box/R1_20261201_195623_aligned/slots.idx'); // spaces in a folder name are escaped
  });
  it('refuses a list it does not know', async () => {
    const s = server({ 'http://h/manifest.json': new TextEncoder().encode('{"schema":"other/1"}') });
    await expect(remoteFolders('http://h', s.fetcher)).rejects.toThrow('known format');
  });
});
