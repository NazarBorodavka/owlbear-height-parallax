/* Loads the panel, defeating the cache, from a file that never changes.
 *
 * This exists because of two failures stacked on each other.
 *
 * First: every local reference carries a content hash so a deploy cannot
 * be shadowed by a stale copy -- except index.html, which is fetched
 * through the manifest's popover URL, a URL with no query. The browser
 * caches that for as long as GitHub Pages asks, and a stale copy asks
 * for main.js at its OLD hash, a URL it also has cached. Stamping
 * everything index.html references achieves nothing if index.html itself
 * is the stale link.
 *
 * Second: the obvious fix -- an inline <script type="module"> in
 * index.html doing the same import -- loaded fine in a bare browser and
 * did nothing at all inside Owlbear. The panel rendered, the stylesheet
 * applied, and no script ran: the signature of an inline script blocked
 * by a Content-Security-Policy on the extension's iframe.
 *
 * So the bootstrap lives in its own file, which can be loaded by src and
 * is therefore allowed. Caching it is harmless because its CONTENTS
 * never change; what changes is the URL it asks for, and no cache can
 * have seen that one. main.js is a single uncached fetch per panel open;
 * everything it imports is content-hashed and cached normally.
 */
/* The SDK is imported HERE, statically, and that is load-bearing.
 *
 * Its message bus is created when the module evaluates, and it learns
 * Owlbear is ready by receiving an OBR_READY message that is sent once.
 * A bus that does not exist yet does not receive it, and OBR.onReady
 * then never fires -- the panel loads and sits on "Waiting for
 * Owlbear..." forever.
 *
 * A static import here is fetched as soon as this file is parsed, in
 * parallel with everything else, which is as early as the SDK loaded
 * back when index.html pointed straight at main.js. Putting it only in
 * main.js would push it behind two serial fetches -- this file, then an
 * intentionally uncacheable main.js.
 *
 * main.js imports the identical URL, so it gets this very instance:
 * module records are keyed by resolved URL. Keep the two specifiers
 * character-for-character the same.
 */
import "https://cdn.jsdelivr.net/npm/@owlbear-rodeo/sdk@3.1.0/+esm";

import(`./main.js?v=${Date.now()}`).catch((e) => {
  const el = document.getElementById("status");
  if (!el) return;
  el.textContent = `Height Layers could not load: ${e && e.message ? e.message : e}`;
  el.className = "status bad";
});
