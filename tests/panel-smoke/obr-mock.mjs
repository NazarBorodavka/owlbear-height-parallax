/* A stand-in for @owlbear-rodeo/sdk, just complete enough to run the real
 * panel against. It is loaded in place of the CDN module by an import map
 * in index.html, so extension/main.js is exercised UNMODIFIED -- the
 * point of the exercise is to test the shipped file, not a copy of it.
 *
 * It also records things the real SDK would not tell us but which
 * HANDOFF 4 makes rules: every metadata key ever written, and every item
 * field an update actually changed. The harness asserts on those, which
 * turns "we promise we never write item.position" into something a
 * machine checks.
 */
const listeners = { meta: [], player: [], ready: [], items: [], party: [],
                    broadcast: {} };

export const spy = {
  metadataWrites: [],        // every key passed to scene.setMetadata
  itemFieldWrites: new Set(), // every item field an update actually changed
  contextMenus: [],
  broadcasts: [],
  uploads: [],
  pickerCalls: [],
  addCalls: 0,
  fogColors: [],
};

const store = { metadata: {}, items: new Map(), selection: [], ready: true,
                dpi: 150,
                // 1600x900 px of screen at half zoom = 3200x1800 scene
                // units, with the top-left of the view at scene (400, 300).
                viewport: { w: 1600, h: 900, x: 400, y: 300, scale: 2 },
                syncMine: false, syncOthers: false,
                failAddItems: null, pickerReturns: [],
                fogColor: "#000000", fogFilled: false };
export const mock = {
  store,
  seedMetadata(m) { Object.assign(store.metadata, m); },
  seedItem(it) { store.items.set(it.id, it); },
  setSelection(ids) {
    store.selection = ids;
    for (const cb of listeners.player) cb(playerPayload());
  },
  /* Sync View, the thing that decides whether the projector is following
   * this view or parked. `mine` is this client broadcasting; `others` is
   * another client in the party doing so -- they are separate because
   * OBR.party excludes the local client, which is the bug HANDOFF 4.6
   * warns about. */
  setSyncView({ mine = store.syncMine, others = store.syncOthers } = {}) {
    store.syncMine = mine;
    store.syncOthers = others;
    for (const cb of listeners.player) cb(playerPayload());
    for (const cb of listeners.party) cb(partyPayload());
  },
  setViewport(v) { Object.assign(store.viewport, v); },
  /* `when` narrows which batch is rejected. Several things add items in
   * response to the same event -- an import's own write and the rebuild
   * of the shown floor's walls -- and a one-shot that fires on whichever
   * arrives first tests whichever arrived first. */
  failNextAddItems(reason, when = () => true) {
    store.failAddItems = { reason, when };
  },
  queuePickedImages(images) { store.pickerReturns = images; },
  /* A second listener on scene metadata stands in for the same scene open
   * in another tab: the SDK broadcasts metadata changes to every client,
   * so anything that reaches this listener would reach that tab. */
  watchAsOtherTab(cb) { listeners.meta.push(cb); },
};

const clone = (v) => JSON.parse(JSON.stringify(v));

/* The SDK's item builders, as plain chainable stubs. Only enough of
 * GenericItemBuilder to let the importer build a Wall the way it really
 * does, so a typo'd method name fails here rather than in a live scene. */
function builder(base) {
  const item = { id: `mock-${Math.random().toString(36).slice(2)}`,
                 position: { x: 0, y: 0 }, rotation: 0, scale: { x: 1, y: 1 },
                 visible: true, locked: false, metadata: {}, ...base };
  const b = {};
  for (const k of ["name", "description", "zIndex", "locked", "metadata",
                   "position", "rotation", "scale", "visible", "layer",
                   "attachedTo", "id", "disableHit", "disableAutoZIndex",
                   "disableAttachmentBehavior", "commands", "fillRule",
                   "fillColor", "fillOpacity", "strokeColor", "strokeOpacity",
                   "strokeWidth", "strokeDash", "startPosition", "endPosition",
                   "width", "height", "shapeType", "style", "points",
                   "tension", "closed"]) {
    b[k] = (v) => { item[k] = v; return b; };
  }
  b.build = () => item;
  return b;
}
/* Only the item types the host actually accepts from addItems. WALL and
 * LIGHT are deliberately absent: the SDK exports builders for them, but
 * the host rejects them -- "items[0].type" must be [CURVE] / [IMAGE] /
 * [LABEL] / [LINE] / [POINTER] / [RULER] / [SHAPE] / [TEXT] / [PATH].
 * Leaving them out of the mock means going back to them fails here too. */
export const buildPath = () => builder({ type: "PATH", layer: "DRAWING" });
export const buildCurve = () => builder({ type: "CURVE", layer: "DRAWING" });
export const buildLine = () => builder({ type: "LINE", layer: "DRAWING" });
export const buildShape = () => builder({ type: "SHAPE", layer: "DRAWING" });
export const Command = { MOVE: 0, LINE: 1, QUAD: 2, CONIC: 3, CUBIC: 4, CLOSE: 5 };
/* buildImage takes an ImageContent (which carries a real url) and an
 * ImageGrid. That url is the thing uploadImages cannot give back and
 * downloadImages can, which is why placing artwork goes through the
 * picker. */
export const buildImage = (image, grid) =>
  builder({ type: "IMAGE", layer: "MAP", image, grid });
/* ImageUpload is an asset-library entry, not a scene item: it has no
 * position, which is exactly why floor artwork cannot be placed
 * automatically and has to be dragged in. */
export const buildImageUpload = (file) => {
  const up = { file, name: "", dpi: 0 };
  const b = {};
  for (const k of ["name", "dpi", "grid", "description", "rotation", "scale",
                   "locked", "visible", "offset"]) {
    b[k] = (v) => { up[k] = v; return b; };
  }
  b.build = () => up;
  return b;
};

const playerPayload = () => ({ id: "me", selection: store.selection.slice(),
                               syncView: store.syncMine });
const partyPayload = () => (store.syncOthers
  ? [{ id: "projector", syncView: true }] : [{ id: "projector", syncView: false }]);

const OBR = {
  onReady(cb) { setTimeout(cb, 0); },
  player: {
    async getRole() { return "GM"; },
    async getSelection() { return store.selection.slice(); },
    async getSyncView() { return store.syncMine; },
    onChange(cb) { listeners.player.push(cb); return () => {}; },
  },
  party: {
    async getPlayers() { return partyPayload(); },
    onChange(cb) { listeners.party.push(cb); return () => {}; },
  },
  /* The viewport, as a screen-cast setup actually uses it: a window of
   * known size whose corners convert to scene coordinates. Note there is
   * no onChange -- the real SDK has none either, which is exactly why the
   * panel offers a re-measure button instead of a live readout. */
  viewport: {
    async getWidth() { return store.viewport.w; },
    async getHeight() { return store.viewport.h; },
    async inverseTransformPoint(p) {
      return { x: store.viewport.x + p.x * store.viewport.scale,
               y: store.viewport.y + p.y * store.viewport.scale };
    },
    async transformPoint(p) {
      return { x: (p.x - store.viewport.x) / store.viewport.scale,
               y: (p.y - store.viewport.y) / store.viewport.scale };
    },
  },
  assets: {
    /* The picker. Returns what the test queued, standing in for the GM
     * choosing images out of their library. */
    async downloadImages(multiple, defaultSearch, typeHint) {
      spy.pickerCalls.push({ multiple, defaultSearch, typeHint });
      return store.pickerReturns.splice(0);
    },
    async uploadImages(images, typeHint) {
      spy.uploads.push(...images.map((i) => ({
        name: i.name, dpi: i.dpi, typeHint,
        bytes: i.file && i.file.size, mime: i.file && i.file.type,
      })));
    },
    async uploadScenes() {},
  },
  contextMenu: {
    async create(m) { spy.contextMenus.push(m); },
    async remove() {},
  },
  /* The panel asks the background page whether the lamp glow is really
   * being drawn, and listens for its answer. There IS no background page
   * here -- it is a separate document with its own OBR connection -- so
   * what this mock reproduces is a question nobody answers, which is also
   * what happens in Owlbear when the page is still starting up. */
  broadcast: {
    async sendMessage(channel, data, opts) {
      spy.broadcasts.push({ channel, data, destination: opts && opts.destination });
    },
    onMessage(channel, cb) {
      (listeners.broadcast[channel] || (listeners.broadcast[channel] = [])).push(cb);
      return () => {};
    },
  },
  scene: {
    async isReady() { return store.ready; },
    onReadyChange(cb) { listeners.ready.push(cb); return () => {}; },
    async getMetadata() { return clone(store.metadata); },
    async setMetadata(update) {
      spy.metadataWrites.push(...Object.keys(update));
      Object.assign(store.metadata, clone(update));
      const snap = clone(store.metadata);
      for (const cb of listeners.meta) cb(snap);
    },
    onMetadataChange(cb) {
      listeners.meta.push(cb);
      return () => { listeners.meta = listeners.meta.filter((f) => f !== cb); };
    },
    fog: {
      async getColor() { return store.fogColor; },
      async setColor(c) { store.fogColor = c; spy.fogColors.push(c); },
      async getFilled() { return store.fogFilled; },
      async setFilled(f) { store.fogFilled = f; },
      async getStrokeWidth() { return 5; },
      async setStrokeWidth() {},
      onChange() { return () => {}; },
    },
    grid: {
      async getDpi() { return store.dpi; },
      async getScale() { return { parsed: { multiplier: 5, unit: "ft", digits: 0 } }; },
      onChange() { return () => {}; },
    },
    items: {
      async addItems(items) {
        spy.addCalls++;
        /* The host's own type check, reproduced: these are the types it
         * accepts, and the real one rejected an item of type WALL with a
         * ValidationError naming every alternative it was not. */
        const ALLOWED = new Set(["CURVE", "IMAGE", "LABEL", "LINE", "POINTER",
                                 "RULER", "SHAPE", "TEXT", "PATH"]);
        const bad = items.find((i) => !ALLOWED.has(i.type));
        if (bad) {
          throw { error: { name: "ValidationError", rejected: bad.type,
            message: `"items[0]" does not match any of the allowed types` } };
        }
        /* The host rejects across a postMessage boundary and does not
         * always reject with an Error. Reproducing that is the only way
         * to prove the panel reports something useful rather than the
         * word "undefined", which is what it used to do. */
        // Boxed, because `undefined` is itself one of the rejection
        // values worth reproducing -- it is the one that produced the
        // original "Import failed: undefined".
        if (store.failAddItems && store.failAddItems.when(items)) {
          const { reason } = store.failAddItems;
          store.failAddItems = null;
          throw reason;
        }
        for (const it of items) store.items.set(it.id, clone(it));
        for (const cb of listeners.items) cb([...store.items.values()]);
      },
      async deleteItems(ids) {
        for (const id of ids) store.items.delete(id);
        for (const cb of listeners.items) cb([...store.items.values()]);
      },
      /* Real getItemBounds measures the rendered item. The mock reads a
       * _bounds the test seeded, because what the importer does with the
       * numbers is the part worth testing, not how Owlbear derives them. */
      async getItemBounds(ids) {
        const it = store.items.get(ids[0]);
        return (it && it._bounds) || { min: { x: 0, y: 0 }, max: { x: 0, y: 0 },
                                       width: 0, height: 0, center: { x: 0, y: 0 } };
      },
      async getItems(filter) {
        const all = [...store.items.values()].map(clone);
        return typeof filter === "function" ? all.filter(filter) : all;
      },
      async updateItems(idsOrItems, update) {
        const ids = idsOrItems.map((x) => (typeof x === "string" ? x : x.id));
        const before = ids.map((id) => clone(store.items.get(id)));
        const drafts = ids.map((id) => clone(store.items.get(id)));
        update(drafts);
        drafts.forEach((d, i) => {
          for (const k of new Set([...Object.keys(d), ...Object.keys(before[i])])) {
            if (JSON.stringify(d[k]) !== JSON.stringify(before[i][k])) {
              spy.itemFieldWrites.add(k);
            }
          }
          store.items.set(d.id, d);
        });
        for (const cb of listeners.items) cb([...store.items.values()]);
      },
      onChange(cb) { listeners.items.push(cb); return () => {}; },
    },
  },
};
export default OBR;
