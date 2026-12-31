import type { ExercisePlan, RepSource, WorkoutMode, WorkoutPlan, WorkoutPlanInput } from "innodigym-web";
import type { PickerImage } from "./images.js";
import { $, announce, h, lsSet } from "./dom.js";

export interface BuilderDeps {
  getPickerImages: () => PickerImage[];
  resolveImageUrl: (u: string | null | undefined) => string;
  uploadImage: (file: File) => Promise<string>;
  savePlan: (plan: WorkoutPlanInput) => WorkoutPlan;
}

const MODE_CHOICES: Array<[string, string]> = [
  ["standard", "Standard"],
  ["eccentric", "Eccentric"],
  ["chain", "Chain / Spring"],
  ["speed", "Speed (isokinetic)"],
];

const REP_SOURCE_CHOICES: Array<[RepSource, string]> = [
  ["max", "Max (higher of L/R)"],
  ["min", "Min (lower of L/R)"],
  ["left", "Left cable only"],
  ["right", "Right cable only"],
];

function q<T extends Element>(root: ParentNode, sel: string): T {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error(`Builder selector not found: ${sel}`);
  return el;
}

export function initBuilder(deps: BuilderDeps, onSaved: (planId: string) => void): { open(plan: WorkoutPlan | null): void } {
  let editingPlanId: string | null = null;

  function fillImageSelect(sel: HTMLSelectElement, currentValue: string): void {
    const val = currentValue || sel.value;
    sel.textContent = "";
    sel.appendChild(h("option", { value: "", text: "— No image —" }));
    const known = new Set<string>([""]);
    const groups: Array<[PickerImage["origin"], string]> = [
      ["uploaded", "Your uploaded images & animations"],
      ["bundled", "Bundled sample images"],
    ];
    const all = deps.getPickerImages();
    for (const [origin, groupLabel] of groups) {
      const items = all.filter((im) => im.origin === origin);
      if (!items.length) continue;
      const og = h("optgroup", { label: groupLabel });
      for (const im of items) {
        og.appendChild(h("option", { value: im.name, text: im.label, title: im.name }));
        known.add(im.name);
      }
      sel.appendChild(og);
    }
    if (val && !known.has(val)) {
      sel.appendChild(h("option", { value: val, text: "External / custom: " + (val.length > 42 ? val.slice(0, 42) + "…" : val), title: val }));
    }
    sel.value = val || "";
  }

  function twinSideName(name: string, isLeft: boolean): string {
    const n = (name || "").trim();
    if (/L\s*\(\s*lewa\s*\)/i.test(n)) return n.replace(/L\s*\(\s*lewa\s*\)/i, isLeft ? "L (lewa)" : "P (prawa)");
    if (/P\s*\(\s*prawa\s*\)/i.test(n)) return n.replace(/P\s*\(\s*prawa\s*\)/i, isLeft ? "L (lewa)" : "P (prawa)");
    if (/\(\s*(?:lewa|L)\s*\)/i.test(n)) return n.replace(/\(\s*(?:lewa|L)\s*\)/i, isLeft ? "(lewa)" : "(prawa)");
    if (/\(\s*(?:prawa|P|R)\s*\)/i.test(n)) return n.replace(/\(\s*(?:prawa|P|R)\s*\)/i, isLeft ? "(lewa)" : "(prawa)");
    if (/\s+Left$/i.test(n)) return n.replace(/\s+Left$/i, isLeft ? " Left" : " Right");
    if (/\s+Right$/i.test(n)) return n.replace(/\s+Right$/i, isLeft ? " Left" : " Right");
    if (/\s+L$/i.test(n)) return n.replace(/\s+L$/i, isLeft ? " L" : " R");
    if (/\s+[RP]$/i.test(n)) return n.replace(/\s+[RP]$/i, isLeft ? " L" : " R");
    return `${n} ${isLeft ? "L" : "R"}`;
  }

  function makeTwinData(ex: ExercisePlan): ExercisePlan {
    const src = ex.rep_source || "max";
    const targetIsLeft = src === "right";
    const out: ExercisePlan = {
      name: twinSideName(ex.name, targetIsLeft),
      mode: ex.mode || "standard",
      rep_source: src === "left" ? "right" : src === "right" ? "left" : src,
      rest_s: ex.rest_s || 60,
      sets: (ex.sets || []).map((s) => ({ weight_kg: s.weight_kg, reps: s.reps, rest_s: s.rest_s })),
      ...(ex.image ? { image: ex.image } : {}),
    };
    if (!ex.image_mirror) out.image_mirror = true;
    return out;
  }

  function allCards(): HTMLDivElement[] {
    return Array.from(document.querySelectorAll<HTMLDivElement>("#wo-ex-cards .ex-card"));
  }

  function makeSetRow(s: { weight_kg: number; reps: number; rest_s: number }, cardEl: HTMLDivElement): HTMLDivElement {
    const numInput = (field: string, labelText: string, val: number, min: number, max: number, step: number) =>
      h("label", { class: "ex-set-cell" },
        h("span", { text: labelText }),
        h("input", { type: "number", min: String(min), max: String(max), step: String(step), required: "", value: val, "data-set-field": field })
      );
    const row = h("div", { class: "ex-set-row" },
      h("span", { class: "set-lbl", text: "#" }),
      numInput("weight_kg", "kg/cable", s.weight_kg ?? 5, 0.5, 100, 0.5),
      numInput("reps", "Reps", s.reps ?? 8, 1, 100, 1),
      numInput("rest_s", "Rest s", s.rest_s ?? 60, 0, 600, 1),
      h("div", { class: "ex-set-actions" },
        h("button", { type: "button", text: "⧉", title: "Duplicate this set", "aria-label": "Duplicate set", "data-set-act": "dup" }),
        h("button", { type: "button", text: "✕", title: "Remove set", "aria-label": "Remove set", "data-set-act": "del" })
      )
    );

    q<HTMLButtonElement>(row, '[data-set-act="dup"]').addEventListener("click", () => {
      if (cardEl.querySelectorAll(".ex-set-row").length >= 30) {
        announce("Maximum 30 sets per exercise.", "error");
        return;
      }
      const cur = { weight_kg: 5, reps: 8, rest_s: 60 };
      row.querySelectorAll<HTMLInputElement>("[data-set-field]").forEach((inp) => {
        const k = inp.dataset.setField as "weight_kg" | "reps" | "rest_s";
        cur[k] = Number(inp.value);
      });
      row.after(makeSetRow(cur, cardEl));
      refreshMeta();
    });
    q<HTMLButtonElement>(row, '[data-set-act="del"]').addEventListener("click", () => {
      if (cardEl.querySelectorAll(".ex-set-row").length <= 1) return;
      row.remove();
      refreshMeta();
    });
    return row;
  }

  function makeExerciseCard(ex: ExercisePlan): HTMLDivElement {
    const nameInp = h("input", { type: "text", required: "", maxlength: "60", value: ex.name || "", "aria-label": "Exercise name", "data-ex-field": "name" });
    const modeSel = h("select", { "data-ex-field": "mode" });
    MODE_CHOICES.forEach(([v, label]) => modeSel.appendChild(h("option", { value: v, text: label })));
    modeSel.value = ex.mode || "standard";

    const repSel = h("select", { "data-ex-field": "rep_source" });
    REP_SOURCE_CHOICES.forEach(([v, label]) => repSel.appendChild(h("option", { value: v, text: label })));
    repSel.value = ex.rep_source || "max";

    const imgSel = h("select", { "data-ex-field": "image", "aria-label": "Exercise artwork" });
    fillImageSelect(imgSel, ex.image || "");

    const thumbBox = h("div", { class: "ex-thumb-box" });
    const thumb = h("img", { class: "ex-thumb-lg", alt: "" });
    thumb.addEventListener("error", () => { thumbBox.hidden = true; });
    thumbBox.appendChild(thumb);
    const imgLabel = h("span", { class: "ex-img-name" });
    const mirChk = h("input", { type: "checkbox", "data-ex-field": "image_mirror", checked: !!ex.image_mirror, title: "Flip artwork left/right horizontally (animation keeps playing)" });
    const fileInp = h("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.svg", hidden: "" });

    const syncThumb = (): void => {
      const val = imgSel.value;
      const u = deps.resolveImageUrl(val);
      thumbBox.hidden = !u;
      thumb.style.transform = mirChk.checked ? "scaleX(-1)" : "";
      if (u && thumb.dataset.u !== u) { thumb.dataset.u = u; thumb.src = u; }
      if (!u) { thumb.dataset.u = ""; thumb.removeAttribute("src"); }
      imgLabel.textContent = val
        ? (deps.getPickerImages().find((im) => im.name === val)?.label || val)
        : "No artwork selected";
    };
    imgSel.addEventListener("change", syncThumb);
    mirChk.addEventListener("change", syncThumb);

    const upBtn = h("button", { type: "button", text: "Upload" });
    upBtn.addEventListener("click", () => fileInp.click());
    fileInp.addEventListener("change", async () => {
      const f = fileInp.files && fileInp.files[0];
      if (!f) return;
      upBtn.disabled = true;
      upBtn.textContent = "Uploading…";
      try {
        const name = await deps.uploadImage(f);
        document.querySelectorAll<HTMLSelectElement>('#wo-ex-cards select[data-ex-field="image"]').forEach((s) => fillImageSelect(s, s.value));
        imgSel.value = name;
        syncThumb();
        announce("Image uploaded — Save plan to keep it.", "success");
      } catch (err) {
        announce((err as Error).message, "error");
      } finally {
        upBtn.disabled = false;
        upBtn.textContent = "Upload";
        fileInp.value = "";
      }
    });

    const urlBtn = h("button", { type: "button", text: "URL…", title: "Use an external https:// image URL instead of a local file" });
    urlBtn.addEventListener("click", () => {
      const v = window.prompt("Image URL (https://… — leave blank for no image):", /^https?:\/\//i.test(imgSel.value) ? imgSel.value : "https://");
      if (v === null) return;
      fillImageSelect(imgSel, v.trim());
      syncThumb();
    });

    const cardEl = h("div", { class: "ex-card" },
      h("div", { class: "ex-card-head" },
        h("span", { class: "ex-num", text: "1." }),
        nameInp,
        h("div", { class: "ex-head-actions" },
          h("button", { type: "button", text: "↑", title: "Move exercise up", "aria-label": "Move exercise up", "data-ex-act": "up" }),
          h("button", { type: "button", text: "↓", title: "Move exercise down", "aria-label": "Move exercise down", "data-ex-act": "down" }),
          h("button", { type: "button", text: "Duplicate", title: "Duplicate exercise", "data-ex-act": "dup" }),
          h("button", { type: "button", text: "Remove", title: "Remove exercise from this draft (only applied when you Save)", "data-ex-act": "remove" })
        )
      ),
      h("div", { class: "ex-fields" },
        h("label", { class: "ex-field-lbl" }, h("span", { text: "Resistance mode" }), modeSel),
        h("label", { class: "ex-field-lbl" }, h("span", { text: "Count reps from" }), repSel)
      ),
      h("p", { class: "small muted", style: "margin:0.25rem 0 0;" },
        "Tip: machine left/right counters are per cable/motor, not body side. Prefer Max unless you verified which motor your cable setup drives."
      ),
      h("div", { class: "ex-img-row" },
        thumbBox,
        h("div", { class: "ex-img-controls" },
          h("label", { class: "ex-field-lbl" }, h("span", { text: "Artwork / animation" }), imgSel),
          h("div", { class: "ex-img-btns" },
            upBtn, urlBtn,
            h("label", { class: "inline small", style: "cursor:pointer;" }, mirChk, h("span", { text: "Mirror" })),
            fileInp
          ),
          imgLabel
        )
      ),
      h("div", { class: "ex-card-footer" },
        h("button", { type: "button", text: "+ Mirrored twin", title: "Insert opposite-side twin after this exercise (swaps L/R naming, flips rep_source left↔right, mirrors artwork)", style: "border-color:var(--accent);", "data-ex-act": "twin" }),
        h("button", { type: "button", text: "+ Add set", "data-ex-act": "addset" })
      ),
      h("div", { class: "ex-sets-head" },
        h("span", { text: "Sets (kg/cable · reps · rest s)" }),
        h("button", { type: "button", text: "Set all = #1", title: "Copy set 1 weight, reps and rest to every set in this exercise", "data-ex-act": "fillsets" })
      )
    );

    const list = h("div", { class: "ex-set-list" });
    const initialSets = ex.sets && ex.sets.length ? ex.sets : [{ weight_kg: 5, reps: 8, rest_s: 60 }];
    initialSets.forEach((s) => list.appendChild(makeSetRow(s, cardEl)));
    cardEl.appendChild(list);

    const canAddCard = (): boolean => {
      if (allCards().length >= 30) { announce("Maximum 30 exercises per plan.", "error"); return false; }
      return true;
    };

    q<HTMLButtonElement>(cardEl, '[data-ex-act="up"]').addEventListener("click", () => {
      if (cardEl.previousElementSibling) { cardEl.previousElementSibling.before(cardEl); refreshMeta(); }
    });
    q<HTMLButtonElement>(cardEl, '[data-ex-act="down"]').addEventListener("click", () => {
      if (cardEl.nextElementSibling) { cardEl.nextElementSibling.after(cardEl); refreshMeta(); }
    });
    q<HTMLButtonElement>(cardEl, '[data-ex-act="dup"]').addEventListener("click", () => {
      if (!canAddCard()) return;
      const copy = makeExerciseCard(readCard(cardEl));
      cardEl.after(copy);
      refreshMeta();
    });
    q<HTMLButtonElement>(cardEl, '[data-ex-act="remove"]').addEventListener("click", () => {
      if (allCards().length <= 1) { announce("A plan needs at least one exercise (or Cancel to discard).", "error"); return; }
      cardEl.remove();
      refreshMeta();
    });
    q<HTMLButtonElement>(cardEl, '[data-ex-act="twin"]').addEventListener("click", () => {
      if (!canAddCard()) return;
      const twin = makeExerciseCard(makeTwinData(readCard(cardEl)));
      cardEl.after(twin);
      refreshMeta();
    });
    q<HTMLButtonElement>(cardEl, '[data-ex-act="addset"]').addEventListener("click", () => {
      const rows = cardEl.querySelectorAll(".ex-set-row");
      if (rows.length >= 30) { announce("Maximum 30 sets per exercise.", "error"); return; }
      const first = rows[0] as Element | undefined;
      if (!first) return;
      const vals = { weight_kg: 5, reps: 8, rest_s: 60 };
      first.querySelectorAll<HTMLInputElement>("[data-set-field]").forEach((inp) => {
        vals[inp.dataset.setField as keyof typeof vals] = Number(inp.value);
      });
      list.appendChild(makeSetRow(vals, cardEl));
      refreshMeta();
    });
    q<HTMLButtonElement>(cardEl, '[data-ex-act="fillsets"]').addEventListener("click", () => {
      const first = cardEl.querySelector<HTMLDivElement>(".ex-set-row");
      if (!first) return;
      const vals: Record<string, string> = {};
      first.querySelectorAll<HTMLInputElement>("[data-set-field]").forEach((inp) => { vals[inp.dataset.setField || ""] = inp.value; });
      cardEl.querySelectorAll(".ex-set-row").forEach((r) => {
        r.querySelectorAll<HTMLInputElement>("[data-set-field]").forEach((inp) => { inp.value = vals[inp.dataset.setField || ""] ?? inp.value; });
      });
      announce("All sets updated to match set 1 (Save plan to keep).", "success");
    });

    syncThumb();
    return cardEl;
  }

  function readCard(cardEl: HTMLDivElement): ExercisePlan {
    const field = <T extends HTMLInputElement | HTMLSelectElement>(k: string): T =>
      q<T>(cardEl, `[data-ex-field="${k}"]`);
    const sets = Array.from(cardEl.querySelectorAll<HTMLDivElement>(".ex-set-row")).map((row) => ({
      weight_kg: Number(q<HTMLInputElement>(row, '[data-set-field="weight_kg"]').value),
      reps: Number(q<HTMLInputElement>(row, '[data-set-field="reps"]').value),
      rest_s: Number(q<HTMLInputElement>(row, '[data-set-field="rest_s"]').value),
    }));
    const out: ExercisePlan = {
      name: field<HTMLInputElement>("name").value.trim(),
      mode: field<HTMLSelectElement>("mode").value as WorkoutMode,
      rep_source: (field<HTMLSelectElement>("rep_source").value || "max") as RepSource,
      rest_s: sets.length ? sets[0].rest_s : 60,
      sets,
    };
    const image = (field<HTMLSelectElement>("image").value || "").trim();
    if (image) out.image = image;
    if (field<HTMLInputElement>("image_mirror").checked) out.image_mirror = true;
    return out;
  }

  function refreshMeta(): void {
    const cards = allCards();
    let totalSets = 0;
    cards.forEach((c, i) => {
      q(c, ".ex-num").textContent = `${i + 1}.`;
      q<HTMLButtonElement>(c, '[data-ex-act="up"]').disabled = i === 0;
      q<HTMLButtonElement>(c, '[data-ex-act="down"]').disabled = i === cards.length - 1;
      const rows = Array.from(c.querySelectorAll<HTMLDivElement>(".ex-set-row"));
      totalSets += rows.length;
      rows.forEach((r, j) => {
        q(r, ".set-lbl").textContent = `#${j + 1}`;
        q<HTMLButtonElement>(r, '[data-set-act="del"]').disabled = rows.length <= 1;
      });
    });
    $("wo-builder-summary").textContent = `${cards.length} exercise${cards.length === 1 ? "" : "s"} · ${totalSets} sets`;
  }

  function defaultExercise(name: string, weight: number, reps: number, restS: number, setsCount: number, repSource: RepSource): ExercisePlan {
    return {
      name,
      mode: "standard",
      rep_source: repSource,
      rest_s: restS,
      sets: Array.from({ length: setsCount }, () => ({ weight_kg: weight, reps, rest_s: restS })),
    };
  }

  function open(plan: WorkoutPlan | null): void {
    editingPlanId = plan && !plan.builtin && plan.id ? plan.id : null;
    $<HTMLInputElement>("wo-plan-name").value = plan ? plan.name : "My workout";
    const container = $("wo-ex-cards");
    container.textContent = "";
    const list: ExercisePlan[] = plan
      ? plan.exercises
      : [
          defaultExercise("Chest Press", 5, 8, 60, 3, "max"),
          defaultExercise("Row", 5, 10, 60, 3, "max"),
        ];
    for (const ex of list) {
      container.appendChild(makeExerciseCard({
        name: ex.name,
        mode: (ex.mode || "standard") as WorkoutMode,
        rep_source: ex.rep_source || "max",
        rest_s: ex.rest_s || 60,
        ...(ex.image ? { image: ex.image } : {}),
        image_mirror: !!ex.image_mirror,
        sets: (ex.sets || []).map((s) => ({ ...s })),
      }));
    }
    refreshMeta();
    $("wo-builder").hidden = false;
    $<HTMLDetailsElement>("sec-wo").open = true;
    $("wo-builder").scrollIntoView({ behavior: "smooth", block: "start" });
    $<HTMLInputElement>("wo-plan-name").focus();
  }

  $("wo-add-ex").addEventListener("click", () => {
    if (allCards().length >= 30) { announce("Maximum 30 exercises per plan.", "error"); return; }
    const card = makeExerciseCard(defaultExercise("New exercise", 5, 8, 60, 3, "max"));
    $("wo-ex-cards").appendChild(card);
    refreshMeta();
    q<HTMLInputElement>(card, '[data-ex-field="name"]').focus();
  });

  $("wo-add-lr-pair").addEventListener("click", () => {
    if (allCards().length > 28) { announce("Adding an L/R pair would exceed 30 exercises.", "error"); return; }
    const l = defaultExercise("New exercise L", 5, 8, 60, 3, "left");
    l.image_mirror = false;
    const r = makeTwinData(l);
    const container = $("wo-ex-cards");
    container.appendChild(makeExerciseCard(l));
    container.appendChild(makeExerciseCard(r));
    refreshMeta();
  });

  $("wo-cancel-edit").addEventListener("click", () => { $("wo-builder").hidden = true; });

  $("wo-builder-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = $<HTMLFormElement>("wo-builder-form");
    if (!form.reportValidity()) return;
    const cards = allCards();
    if (!cards.length) { announce("Add at least one exercise.", "error"); return; }
    const exercises = cards.map(readCard);
    const plan: WorkoutPlanInput = { name: $<HTMLInputElement>("wo-plan-name").value.trim(), exercises };
    if (editingPlanId) {
      // Built-in plans never reuse starter IDs on save: bridge.savePlan validates ids & starter IDs are never overwritten by UI save.
      plan.id = editingPlanId;
    }
    try {
      const saved = deps.savePlan(plan);
      lsSet("innodigym.woPlanId", saved.id);
      $("wo-builder").hidden = true;
      onSaved(saved.id);
      announce("Workout plan saved.", "success");
    } catch (err) {
      announce((err as Error).message, "error");
    }
  });

  return { open };
}
