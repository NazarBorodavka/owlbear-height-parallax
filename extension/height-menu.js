/* The "Set height" context-menu embed (HANDOFF 6.6).
 *
 * A separate document with its own SDK connection, because an Owlbear
 * context-menu embed is an iframe: it cannot share state with the panel
 * and must not assume the panel is even open. Everything it needs is in
 * scene metadata, which both read the same way.
 *
 * Same rule as the panel, and it is the reason this file is so short:
 * the only thing it ever writes is our own metadata key on the items the
 * GM right-clicked. It never touches position.
 */
import OBR from "https://cdn.jsdelivr.net/npm/@owlbear-rodeo/sdk@3.1.0/+esm";
import {
  CONFIG_KEY, HEIGHT_KEY, HEIGHT_STEP, HEIGHT_MAX,
  normaliseConfig, snapHeight, isConfigured, itemHeight,
} from "./config.mjs";

const fmtH = (h) => `${h.toFixed(1).replace(/\.0$/, "")} cell${h === 1 ? "" : "s"}`;
let ids = [];

async function load() {
  const [meta, sel] = await Promise.all([
    OBR.scene.getMetadata(),
    OBR.player.getSelection(),
  ]);
  ids = sel || [];
  const cfg = normaliseConfig(meta[CONFIG_KEY]);
  const items = ids.length
    ? await OBR.scene.items.getItems((it) => ids.includes(it.id)) : [];
  render(cfg, items);
}

function render(cfg, items) {
  const cur = document.getElementById("cur");
  const quick = document.getElementById("quick");
  quick.innerHTML = "";
  if (!items.length) {
    cur.textContent = "Nothing selected.";
    return;
  }
  const heights = [...new Set(items.map(itemHeight))];
  cur.innerHTML = heights.length > 1
    ? `${items.length} items, <b>mixed heights</b>`
    : `${items.length === 1 ? (items[0].name || "1 item") : items.length + " items"} at <b>${fmtH(heights[0])}</b>`;

  const add = (label, fn, title) => {
    const b = document.createElement("button");
    b.textContent = label;
    if (title) b.title = title;
    b.addEventListener("click", () => set(fn(heights)));
    quick.append(b);
  };

  add("Ground", () => 0);
  for (const l of cfg.layers) {
    if (!isConfigured(l)) continue;
    add(l.label, () => l.heightCells, `${l.label} at ${fmtH(l.heightCells)}`);
  }
  // The steppers stay available even with no layers configured at all, so
  // a height that matches no slot is reachable -- which the save format
  // explicitly allows (an unlabeled ledge at 1.5).
  const base = heights.length > 1 ? 0 : heights[0];
  add("-0.5", () => Math.max(0, snapHeight(base - HEIGHT_STEP)));
  add("+0.5", () => Math.min(HEIGHT_MAX, snapHeight(base + HEIGHT_STEP)));
}

async function set(height) {
  if (!ids.length) return;
  await OBR.scene.items.updateItems(ids, (drafts) => {
    for (const it of drafts) {
      if (!height) delete it.metadata[HEIGHT_KEY];
      else it.metadata[HEIGHT_KEY] = height;
    }
  });
  await load();                     // reflect it rather than guess at it
}

OBR.onReady(() => {
  load().catch((e) => {
    document.getElementById("cur").textContent = `Could not read the scene: ${e.message}`;
  });
  OBR.player.onChange(() => load().catch(() => {}));
});
