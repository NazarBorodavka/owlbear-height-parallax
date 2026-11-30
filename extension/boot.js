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
import(`./main.js?v=${Date.now()}`).catch((e) => {
  const el = document.getElementById("status");
  if (!el) return;
  el.textContent = `Height Layers could not load: ${e && e.message ? e.message : e}`;
  el.className = "status bad";
});
