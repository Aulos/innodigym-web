/**
 * Minimal, dependency-free ZIP writer/reader using standard Web Streams
 * (`CompressionStream` / `DecompressionStream('deflate-raw')` — available in modern browsers and Node 18+).
 *
 * Produces standard `.zip` archives (`workouts.json` + `images/...`) compatible with Python `zipfile`
 * and the Innodigym Python bridge. Guards against zip-slip paths, encrypted entries, and zip bombs.
 */

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder("utf-8", { fatal: true });

function toBytes(view: ArrayBufferView | ArrayBuffer): Uint8Array {
  if (view instanceof Uint8Array) return view;
  if (view instanceof ArrayBuffer) return new Uint8Array(view);
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array | null> {
  const Ctor = (globalThis as unknown as { CompressionStream?: new (f: string) => TransformStream }).CompressionStream;
  if (!Ctor) return null;
  const copy = new Uint8Array(data.length);
  copy.set(data);
  const blob = new Blob([copy.buffer]);
  const stream = blob.stream().pipeThrough(new Ctor("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const Ctor = (globalThis as unknown as { DecompressionStream?: new (f: string) => TransformStream }).DecompressionStream;
  if (!Ctor) throw new Error("DecompressionStream is not available in this environment");
  const copy = new Uint8Array(data.length);
  copy.set(data);
  const blob = new Blob([copy.buffer]);
  const stream = blob.stream().pipeThrough(new Ctor("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

class ByteWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(initial = 4096) {
    this.buf = new Uint8Array(initial);
  }

  private ensure(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + extra) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }

  u16(v: number): void {
    this.bytes(Uint8Array.of(v & 0xff, (v >>> 8) & 0xff));
  }

  u32(v: number): void {
    this.bytes(Uint8Array.of(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff));
  }

  get offset(): number {
    return this.len;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

/** Create a standard ZIP archive from UTF-8/binary entries. */
export async function createZip(entries: ZipEntry[], opts: { deflate?: boolean } = {}): Promise<Uint8Array> {
  const wantDeflate = opts.deflate ?? true;
  const w = new ByteWriter();
  const central: Array<{
    name: Uint8Array;
    method: number;
    crc: number;
    compSize: number;
    uncompSize: number;
    offset: number;
  }> = [];

  const seen = new Set<string>();
  for (const e of entries) {
    const cleanName = e.name.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanName || cleanName.endsWith("/") || cleanName.split("/").includes("..")) {
      throw new Error(`Unsafe ZIP entry name: ${e.name}`);
    }
    if (seen.has(cleanName)) throw new Error(`Duplicate ZIP entry name: ${cleanName}`);
    seen.add(cleanName);

    const nameBytes = utf8Enc.encode(cleanName);
    const raw = e.data;
    const crc = crc32(raw);
    let method = 0;
    let comp = raw;
    if (wantDeflate && raw.length >= 64) {
      const deflated = await deflateRaw(raw);
      if (deflated && deflated.length < raw.length) {
        method = 8;
        comp = deflated;
      }
    }

    const offset = w.offset;
    // Local file header (version needed 20, UTF-8 flag 0x0800, fixed DOS date 2026-01-01)
    w.u32(0x04034b50);
    w.u16(20);
    w.u16(0x0800);
    w.u16(method);
    w.u16(0);
    w.u16(0x4821);
    w.u32(crc);
    w.u32(comp.length);
    w.u32(raw.length);
    w.u16(nameBytes.length);
    w.u16(0);
    w.bytes(nameBytes);
    w.bytes(comp);

    central.push({ name: nameBytes, method, crc, compSize: comp.length, uncompSize: raw.length, offset });
  }

  const cdOffset = w.offset;
  for (const c of central) {
    w.u32(0x02014b50);
    w.u16(20);
    w.u16(20);
    w.u16(0x0800);
    w.u16(c.method);
    w.u16(0);
    w.u16(0x4821);
    w.u32(c.crc);
    w.u32(c.compSize);
    w.u32(c.uncompSize);
    w.u16(c.name.length);
    w.u16(0); // extra len
    w.u16(0); // comment len
    w.u16(0); // disk number
    w.u16(0); // internal attrs
    w.u32(0); // external attrs
    w.u32(c.offset);
    w.bytes(c.name);
  }
  const cdSize = w.offset - cdOffset;

  w.u32(0x06054b50);
  w.u16(0);
  w.u16(0);
  w.u16(central.length);
  w.u16(central.length);
  w.u32(cdSize);
  w.u32(cdOffset);
  w.u16(0);
  return w.finish();
}

export function isSafeZipEntryName(name: string): boolean {
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  return !name.split("/").some((part) => part === "..");
}

export interface ReadZipOptions {
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  maxEntries?: number;
}

/** Read a ZIP archive into a Map of entry name -> bytes (method 0 store & method 8 deflate). */
export async function readZip(bytes: Uint8Array, opts: ReadZipOptions = {}): Promise<Map<string, Uint8Array>> {
  const maxCompressed = opts.maxCompressedBytes ?? 64 * 1024 * 1024;
  const maxUncompressed = opts.maxUncompressedBytes ?? 160 * 1024 * 1024;
  const maxEntries = opts.maxEntries ?? 1000;

  if (bytes.length > maxCompressed) throw new Error(`ZIP archive too large (max ${maxCompressed} bytes).`);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o: number) => view.getUint16(o, true);
  const u32 = (o: number) => view.getUint32(o, true);

  const minEocd = 22;
  if (bytes.length < minEocd) throw new Error("Not a ZIP archive (too small).");
  let eocd = -1;
  for (let i = bytes.length - minEocd; i >= Math.max(0, bytes.length - minEocd - 65535); i--) {
    if (u32(i) === 0x06054b50 && i + minEocd + u16(i + 20) === bytes.length) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error("ZIP End of Central Directory record not found.");

  const count = u16(eocd + 10);
  const cdSize = u32(eocd + 12);
  const cdOffset = u32(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("ZIP64 archives are not supported.");
  }
  if (count > maxEntries) throw new Error(`Too many ZIP entries (${count} > ${maxEntries}).`);
  if (cdOffset + cdSize > bytes.length) throw new Error("Corrupt ZIP central directory bounds.");

  const out = new Map<string, Uint8Array>();
  let offset = cdOffset;
  let totalUncompressed = 0;

  for (let n = 0; n < count; n++) {
    if (offset + 46 > bytes.length || u32(offset) !== 0x02014b50) {
      throw new Error("Corrupt ZIP central directory header.");
    }
    const flags = u16(offset + 8);
    const method = u16(offset + 10);
    const expectedCrc = u32(offset + 16);
    const compSize = u32(offset + 20);
    const uncompSize = u32(offset + 24);
    const nameLen = u16(offset + 28);
    const extraLen = u16(offset + 30);
    const commentLen = u16(offset + 32);
    const localOffset = u32(offset + 42);

    if (flags & 0x1) throw new Error("Encrypted ZIP entries are not supported.");
    if (method !== 0 && method !== 8) throw new Error(`Unsupported ZIP compression method ${method}.`);
    if (offset + 46 + nameLen + extraLen + commentLen > bytes.length) throw new Error("Truncated ZIP header.");

    const name = utf8Dec.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    offset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue; // directory marker
    if (!isSafeZipEntryName(name)) throw new Error(`Unsafe path in ZIP archive: ${name}`);

    totalUncompressed += uncompSize;
    if (totalUncompressed > maxUncompressed) throw new Error("Uncompressed ZIP size exceeds safety limit.");

    if (localOffset + 30 > bytes.length || u32(localOffset) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP local header for ${name}.`);
    }
    const localNameLen = u16(localOffset + 26);
    const localExtraLen = u16(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.length) throw new Error(`Truncated data for ZIP entry ${name}.`);

    const compressed = bytes.slice(dataStart, dataEnd);
    const data = method === 8 ? await inflateRaw(compressed) : toBytes(compressed).slice();
    if (data.length !== uncompSize) {
      throw new Error(`Size mismatch for ZIP entry ${name}: expected ${uncompSize}, got ${data.length}.`);
    }
    if (crc32(data) !== expectedCrc) throw new Error(`CRC mismatch for ZIP entry ${name}.`);
    out.set(name, data);
  }
  return out;
}
