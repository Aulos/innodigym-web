import { IMAGE_NAME_RE, type WorkoutPlan } from "innodigym-web";

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_SVG_BYTES = 2 * 1024 * 1024;

const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_ALLOWED_TAGS = new Set([
  "svg", "g", "defs", "style", "title", "desc",
  "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "animate", "animateTransform", "animateMotion", "animateColor",
  "linearGradient", "radialGradient", "stop", "clipPath",
]);
const SVG_ANIM_ATTRS = new Set([
  "x", "y", "x1", "x2", "y1", "y2", "cx", "cy", "r", "rx", "ry",
  "width", "height", "d", "points", "opacity", "fill", "stroke", "stroke-width",
  "stroke-dashoffset", "stroke-dasharray", "fill-opacity", "stroke-opacity",
  "transform", "visibility",
]);
const SVG_TRANSFORM_TYPES = new Set(["translate", "scale", "rotate", "skewx", "skewy"]);

function cleanSvgAttrValue(val: string): string | null {
  const low = val.toLowerCase();
  if (low.includes("javascript:") || low.includes("vbscript:") || low.includes("expression(") || low.includes("data:")) return null;
  const re = /url\s*\(\s*([^)]*?)\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(val)) !== null) {
    const target = m[1].trim().replace(/^['"]|['"]$/g, "").trim();
    if (!target.startsWith("#")) return null;
  }
  return val;
}

function cleanStyleText(txt: string): string | null {
  const low = txt.toLowerCase();
  for (const bad of ["@import", "expression(", "javascript:", "vbscript:", "behavior:", "-moz-binding", "url(", "<"]) {
    if (low.includes(bad)) return null;
  }
  return txt;
}

function localName(name: string): string {
  const idx = name.indexOf(":");
  return (idx >= 0 ? name.slice(idx + 1) : name).replace(/^\{.*\}/, "");
}

/** Sanitize animated SVG (SMIL/CSS) to the strict vector + animation allowlist. */
export function sanitizeSvg(text: string): string {
  const byteLen = new TextEncoder().encode(text).length;
  if (byteLen > MAX_SVG_BYTES) throw new Error("SVG file too large (maximum 2 MB).");
  const up = text.toUpperCase();
  if (up.includes("<!DOCTYPE") || up.includes("<!ENTITY")) {
    throw new Error("SVG with DOCTYPE/ENTITY declarations is not allowed.");
  }
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  if (doc.querySelector("parsererror") || !doc.documentElement) {
    throw new Error("Invalid SVG XML.");
  }
  const root = doc.documentElement;
  if (localName(root.tagName).toLowerCase() !== "svg") throw new Error("Root element must be <svg>.");

  const counter = { n: 0 };

  const cleanEl = (src: Element, depth: number): Element | null => {
    counter.n++;
    if (depth > 32 || counter.n > 15000) throw new Error("SVG is too complex (too many nodes).");
    const tag = localName(src.tagName);
    // Keep exact case for camelCase SVG/SMIL tags like animateTransform:
    const canonicalTag = [...SVG_ALLOWED_TAGS].find((t) => t.toLowerCase() === tag.toLowerCase()) ?? tag;
    if (!SVG_ALLOWED_TAGS.has(tag) && !SVG_ALLOWED_TAGS.has(canonicalTag)) return null;
    const useTag = SVG_ALLOWED_TAGS.has(tag) ? tag : canonicalTag;
    if (!SVG_ALLOWED_TAGS.has(useTag)) return null;

    const out = document.createElementNS(SVG_NS, useTag);
    out.setAttribute("xmlns", SVG_NS);
    for (const attr of Array.from(src.attributes)) {
      const kl = localName(attr.name).toLowerCase();
      if (attr.name.includes(":") || kl.startsWith("on") || ["href", "src", "srcset", "style", "xmlns"].includes(kl)) continue;
      const cv = cleanSvgAttrValue(attr.value);
      if (cv !== null) out.setAttribute(localName(attr.name), cv);
    }

    const findAttr = (name: string): string | null => {
      for (const a of Array.from(out.attributes)) {
        if (a.name.toLowerCase() === name) return a.name;
      }
      return null;
    };

    if (useTag === "animate" || useTag === "animateColor") {
      const akey = findAttr("attributename");
      const aname = (akey ? out.getAttribute(akey) || "" : "").toLowerCase();
      const allowed = useTag === "animate" ? SVG_ANIM_ATTRS : new Set(["fill", "stroke", "stop-color"]);
      if (!allowed.has(aname)) return null;
      if (akey) out.setAttribute(akey, aname);
    } else if (useTag === "animateTransform") {
      const akey = findAttr("attributename");
      if (akey) out.removeAttribute(akey);
      out.setAttribute("attributeName", "transform");
      const tkey = findAttr("type");
      const tval = (tkey ? out.getAttribute(tkey) || "translate" : "translate").toLowerCase();
      if (!SVG_TRANSFORM_TYPES.has(tval)) return null;
      if (tkey) out.setAttribute(tkey, tval);
      else out.setAttribute("type", "translate");
    }

    if (useTag === "style") {
      const cleaned = cleanStyleText((src.textContent || "").slice(0, 50000));
      if (cleaned === null) return null;
      out.textContent = cleaned;
    } else if (useTag === "title" || useTag === "desc") {
      out.textContent = (src.textContent || "").slice(0, 1000);
    } else {
      for (const child of Array.from(src.children)) {
        const cc = cleanEl(child, depth + 1);
        if (cc) out.appendChild(cc);
      }
    }
    return out;
  };

  const cleanRoot = cleanEl(root, 0);
  if (!cleanRoot) throw new Error("SVG root could not be sanitized.");
  return new XMLSerializer().serializeToString(cleanRoot);
}

export function sniffRaster(data: Uint8Array): { ext: string; mime: string } | null {
  if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return { ext: ".png", mime: "image/png" };
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { ext: ".jpg", mime: "image/jpeg" };
  }
  if (data.length >= 6) {
    const head = String.fromCharCode(data[0], data[1], data[2], data[3], data[4], data[5]);
    if (head === "GIF87a" || head === "GIF89a") return { ext: ".gif", mime: "image/gif" };
  }
  if (data.length >= 12) {
    const riff = String.fromCharCode(data[0], data[1], data[2], data[3]);
    const webp = String.fromCharCode(data[8], data[9], data[10], data[11]);
    if (riff === "RIFF" && webp === "WEBP") return { ext: ".webp", mime: "image/webp" };
  }
  return null;
}

export function newImageName(ext: string): string {
  const hex = crypto.randomUUID().replace(/-/g, "");
  return `${hex}${ext}`;
}

/** Validate + normalize a user-uploaded File into storable bytes and its canonical filename. */
export async function prepareImageFile(file: File): Promise<{ name: string; blob: Blob }> {
  if (file.size < 1 || file.size > MAX_IMAGE_BYTES) throw new Error("Image must be between 1 byte and 4 MB.");
  const buf = new Uint8Array(await file.arrayBuffer());
  const headText = new TextDecoder("utf-8", { fatal: false }).decode(buf.slice(0, 256)).trimStart();
  const isSvg = file.type === "image/svg+xml" || headText.startsWith("<");
  if (isSvg) {
    if (buf.length > MAX_SVG_BYTES) throw new Error("SVG file too large (maximum 2 MB).");
    const clean = sanitizeSvg(new TextDecoder("utf-8").decode(buf));
    return { name: newImageName(".svg"), blob: new Blob([clean], { type: "image/svg+xml" }) };
  }
  const sniffed = sniffRaster(buf);
  if (!sniffed) throw new Error("Unsupported image content — only real PNG, JPEG, GIF, or WebP files are accepted.");
  // Store exact raster bytes unmodified so GIF/WebP animation loops are preserved:
  return { name: newImageName(sniffed.ext), blob: new Blob([buf.slice().buffer], { type: sniffed.mime }) };
}

export interface PickerImage {
  name: string;
  origin: "uploaded" | "bundled";
  label: string;
  url: string;
}

const BUNDLED_STEMS = [
  ["bulgarian_belt", "Bulgarian Belt"],
  ["hip_abduction", "Hip Abduction"],
  ["hip_hinge_cable", "Hip Hinge Cable"],
  ["one_arm_row", "One Arm Row"],
  ["woodchopper", "Woodchopper"],
] as const;

const BUNDLED_NAMES = new Set<string>(BUNDLED_STEMS.flatMap(([s]) => [`${s}.gif`, `${s}.png`]));

const DB_NAME = "innodigym-web-images";
const STORE = "images";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

export class ImageStore {
  private urls = new Map<string, string>();
  private blobs = new Map<string, Blob>();

  async init(): Promise<void> {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE, "readonly");
      const store = tx.objectStore(STORE);
      const keys = (await idbReq(store.getAllKeys())) as string[];
      const vals = await idbReq(store.getAll());
      keys.forEach((k, i) => {
        const b = vals[i];
        if (typeof b !== "undefined" && b instanceof Blob) {
          this.blobs.set(k, b);
          this.urls.set(k, URL.createObjectURL(b));
        }
      });
    } finally {
      db.close();
    }
  }

  resolveImageUrl(u: string | null | undefined): string {
    const s = String(u || "").trim();
    if (!s) return "";
    if (/^(https?:\/\/|data:image\/|blob:)/i.test(s)) return s;
    const cached = this.urls.get(s);
    if (cached) return cached;
    return `./images/${encodeURIComponent(s)}`;
  }

  async putBlob(name: string, blob: Blob): Promise<void> {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE, "readwrite");
      await idbReq(tx.objectStore(STORE).put(blob, name));
    } finally {
      db.close();
    }
    const old = this.urls.get(name);
    if (old) URL.revokeObjectURL(old);
    this.blobs.set(name, blob);
    this.urls.set(name, URL.createObjectURL(blob));
  }

  getBlob(name: string): Blob | undefined {
    return this.blobs.get(name);
  }

  hasUploaded(name: string): boolean {
    return this.blobs.has(name);
  }

  hasLocal(name: string): boolean {
    return this.blobs.has(name) || BUNDLED_NAMES.has(name);
  }

  async getLocalBytes(name: string): Promise<Uint8Array | null> {
    const b = this.blobs.get(name);
    if (b) return new Uint8Array(await b.arrayBuffer());
    if (BUNDLED_NAMES.has(name)) {
      try {
        const r = await fetch(`./images/${encodeURIComponent(name)}`);
        if (!r.ok) return null;
        return new Uint8Array(await r.arrayBuffer());
      } catch {
        return null;
      }
    }
    return null;
  }

  /** Validate ZIP-provided image bytes with the exact same rules as single-file upload. */
  async putVerifiedZipImage(name: string, data: Uint8Array): Promise<{ bytes: Uint8Array; mime: string }> {
    const lower = name.toLowerCase();
    if (lower.endsWith(".svg")) {
      if (data.length > MAX_SVG_BYTES) throw new Error(`SVG image ${name} exceeds 2 MB.`);
      const clean = sanitizeSvg(new TextDecoder("utf-8").decode(data));
      const enc = new TextEncoder().encode(clean);
      return { bytes: enc, mime: "image/svg+xml" };
    }
    const sniffed = sniffRaster(data);
    const expectedExt = "." + lower.split(".").pop();
    if (!sniffed) throw new Error(`Unsupported raster bytes in ${name}`);
    if (sniffed.ext !== expectedExt && !(sniffed.ext === ".jpg" && expectedExt === ".jpeg")) {
      throw new Error(`Image content extension mismatch in ${name} (bytes are ${sniffed.ext}).`);
    }
    return { bytes: data.slice(), mime: sniffed.mime };
  }

  async findIdenticalUploaded(data: Uint8Array): Promise<string | null> {
    for (const [name, blob] of this.blobs) {
      if (blob.size !== data.length) continue;
      const existing = new Uint8Array(await blob.arrayBuffer());
      let same = existing.length === data.length;
      for (let i = 0; same && i < data.length; i++) if (existing[i] !== data[i]) same = false;
      if (same) return name;
    }
    return null;
  }

  listPickerImages(plans: WorkoutPlan[]): PickerImage[] {
    const usedBy = new Map<string, string[]>();
    for (const plan of plans) {
      for (const ex of plan.exercises) {
        if (ex.image && IMAGE_NAME_RE.test(ex.image)) {
          const list = usedBy.get(ex.image) ?? [];
          if (!list.includes(ex.name)) list.push(ex.name);
          usedBy.set(ex.image, list);
        }
      }
    }

    const out: PickerImage[] = [];
    for (const name of Array.from(this.blobs.keys()).sort()) {
      const ext = name.split(".").pop() || "";
      const who = usedBy.get(name) ?? [];
      const label = who.length
        ? `${who[0]}${who.length > 1 ? ` +${who.length - 1}` : ""} (${ext})`
        : `Uploaded ${name.slice(0, 8)}… (${ext})`;
      out.push({ name, origin: "uploaded", label, url: this.urls.get(name) || "" });
    }
    for (const [stem, title] of BUNDLED_STEMS) {
      for (const ext of ["gif", "png"]) {
        const name = `${stem}.${ext}`;
        out.push({ name, origin: "bundled", label: `${title} (${ext.toUpperCase()})`, url: `./images/${name}` });
      }
    }
    return out;
  }
}
