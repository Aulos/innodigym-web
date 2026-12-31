export type NoticeKind = "error" | "success" | "info";

export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required DOM element #${id}`);
  return el as T;
}

export const lsGet = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

export const lsSet = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* quota / private browsing */
  }
};

let bannerTimer: ReturnType<typeof setTimeout> | null = null;

export function initToast(): void {
  $("banner-close").addEventListener("click", () => {
    if (bannerTimer) clearTimeout(bannerTimer);
    $("banner").hidden = true;
  });
}

export function announce(msg: string, kind: NoticeKind = "info"): void {
  const announcer = $("announcer");
  const banner = $("banner");
  announcer.textContent = "";
  setTimeout(() => {
    announcer.textContent = msg;
  }, 40);
  $("banner-text").textContent = (kind === "error" ? "⚠ " : kind === "success" ? "✓ " : "") + msg;
  banner.hidden = false;
  banner.className = kind === "error" ? "error" : kind === "success" ? "success" : "";
  banner.setAttribute("role", kind === "error" ? "alert" : "status");
  if (bannerTimer) clearTimeout(bannerTimer);
  bannerTimer = null;
  if (kind !== "error") {
    bannerTimer = setTimeout(() => {
      banner.hidden = true;
    }, 5000);
  }
}

export function srSay(text: string): void {
  const announcer = $("announcer");
  announcer.textContent = "";
  setTimeout(() => {
    announcer.textContent = text;
  }, 40);
}

export const fmt = (v: unknown, digits = 1): string =>
  typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "—";

export function fmtDuration(s: unknown): string {
  const sec = Math.max(0, Math.round(Number(s) || 0));
  const m = Math.floor(sec / 60);
  return m ? `${m}m ${sec % 60}s` : `${sec}s`;
}

export function summarizeValues(vals: number[]): string {
  const uniq = [...new Set(vals.filter((v) => Number.isFinite(v)))].sort((a, b) => a - b);
  if (!uniq.length) return "—";
  if (uniq.length === 1) return String(uniq[0]);
  if (uniq.length <= 3) return uniq.join("/");
  return `${uniq[0]}–${uniq[uniq.length - 1]}`;
}

type AttrPrimitive = string | number | boolean | null | undefined;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, AttrPrimitive | EventListener> & { value?: string | number; checked?: boolean },
  ...kids: Array<Node | string | null | undefined>
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "value" || k === "checked" || v == null) continue;
      if (k === "class") el.className = String(v);
      else if (k === "text") el.textContent = String(v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      else if (k === "hidden") {
        if (v === true || v === "") el.setAttribute("hidden", "");
      } else el.setAttribute(k, String(v));
    }
  }
  for (const c of kids.flat()) {
    if (c == null) continue;
    el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  if (attrs) {
    if (attrs.value != null && "value" in el) {
      (el as HTMLInputElement).value = String(attrs.value);
    }
    if (attrs.checked != null && "checked" in el) {
      (el as HTMLInputElement).checked = Boolean(attrs.checked);
    }
  }
  return el;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
