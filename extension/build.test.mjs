/* The deployable build.
 *
 * Exists because of a real failure: a fix was pushed, deployed correctly,
 * and then not run. GitHub Pages serves with `cache-control:
 * max-age=600`, and a browser will keep executing a ten-minute-old
 * main.js inside Owlbear's extension iframe -- a hard reload of the
 * Owlbear tab does not reliably revalidate a cross-origin iframe's
 * subresources. Two rounds of debugging went into a bug that had already
 * been fixed on the server.
 *
 * So every local reference now carries a content hash, and these tests
 * keep it that way and make sure stamping never corrupts the code it
 * rewrites.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const build = (base = "https://example.github.io/demo") => {
  const out = mkdtempSync(join(tmpdir(), "hl-build-"));
  execFileSync(process.execPath,
    [join(ROOT, "tools", "build-manifest.mjs"), base, out], { stdio: "pipe" });
  return out;
};
const read = (dir, f) => readFileSync(join(dir, f), "utf8");
const idOf = (dir) => read(dir, "main.js").match(/const BUILD_ID = "([^"]+)"/)[1];

test("every local reference carries the build id", () => {
  const out = build();
  const id = idOf(out);
  assert.match(id, /^[0-9a-f]{8}$/, `build id was ${id}`);

  /* index.html carries no stamps, and loads main.js plainly.
   *
   * Three attempts to be cleverer than this each failed in a different
   * silent way: an inline module script (blocked by the CSP on Owlbear's
   * extension iframe -- panel renders, nothing runs), a build-time stamp
   * on index.html (cached under a query-less URL, so it only ever handed
   * out stale stamps for everything else), and a dynamic import from a
   * bootstrap file (after which the SDK no longer received Owlbear's
   * one-shot OBR_READY and the panel waited forever).
   *
   * Pages caches this file for ten minutes. That is the cost, and the
   * build id in the panel's corner is what makes it visible. */
  assert.doesNotMatch(read(out, "index.html"), /src="[^"]*\?v=/);
  assert.doesNotMatch(read(out, "index.html"), /href="style\.css\?v=/);
  assert.match(read(out, "index.html"), /<script type="module" src="main\.js"><\/script>/,
               "index.html must load main.js directly");
  assert.doesNotMatch(read(out, "index.html"), /<script(?![^>]*\bsrc=)/,
                      "index.html must contain no inline script");

  /* background.html is the other page Owlbear fetches through the
   * manifest, so it is cached under a query-less URL exactly as
   * index.html is and must stay just as plain. */
  assert.doesNotMatch(read(out, "background.html"), /src="[^"]*\?v=/);
  assert.match(read(out, "background.html"),
               /<script type="module" src="background\.js"><\/script>/);

  for (const dep of ["config.mjs", "visibility.mjs", "uvtt.mjs", "smoke.mjs",
                     "parallax.mjs", "footprint.mjs", "lightfx.mjs"]) {
    assert.match(read(out, "main.js"),
      new RegExp(`from "\\./${dep.replace(".", "\\.")}\\?v=${id}"`), dep);
  }
  /* The background page's imports are stamped even though the page
   * itself is not -- that is the half of it that ever went stale. */
  for (const dep of ["config.mjs", "smoke.mjs", "lightfx.mjs"]) {
    assert.match(read(out, "background.js"),
      new RegExp(`from "\\./${dep.replace(".", "\\.")}\\?v=${id}"`),
      `background.js -> ${dep}`);
  }
  // The context-menu embed is reached through a URL built at runtime, so
  // its literal has to be stamped too or it stays cacheable.
  assert.match(read(out, "main.js"),
    new RegExp(`asset\\("height-menu\\.html\\?v=${id}"\\)`));
  rmSync(out, { recursive: true, force: true });
});

test("stamping changes nothing except the references", () => {
  // The rewrite is a handful of regexes over real source. If one of them
  // ever matches more than it should, this is what catches it.
  const out = build();
  const id = idOf(out);
  for (const f of ["main.js", "index.html", "height-menu.js",
                   "height-menu.html", "config.mjs", "visibility.mjs",
                   "uvtt.mjs", "smoke.mjs", "parallax.mjs", "footprint.mjs",
                   "lightfx.mjs", "background.js", "background.html"]) {
    const stripped = read(out, f).split(`?v=${id}`).join("")
      .replace(`const BUILD_ID = "${id}";`, 'const BUILD_ID = "dev";');
    assert.equal(stripped, readFileSync(join(ROOT, "extension", f), "utf8"),
                 `${f} differs beyond its stamps`);
  }
  rmSync(out, { recursive: true, force: true });
});

test("the id follows the code, not the deployment URL", () => {
  const a = build();
  const b = build("https://other.example/x");
  // The base URL only affects the manifest, which is not part of the
  // hash: identical code must keep its id, or every deploy would
  // pointlessly invalidate every cached file and the header would be
  // doing nothing.
  assert.equal(idOf(a), idOf(b));
  rmSync(a, { recursive: true, force: true });
  rmSync(b, { recursive: true, force: true });
});

test("tests and fixtures are never deployed", () => {
  const out = build();
  const names = readdirSync(out);
  assert.ok(!names.some((n) => n.endsWith(".test.mjs")), names.join(", "));
  assert.ok(!names.includes("fixtures"), names.join(", "));
  // ...and everything the extension actually needs is.
  for (const n of ["manifest.json", "index.html", "main.js", "style.css",
                   "icon.svg", "config.mjs", "visibility.mjs", "uvtt.mjs",
                   "smoke.mjs", "parallax.mjs", "footprint.mjs",
                   "height-menu.html", "height-menu.js",
                   "lightfx.mjs", "background.js", "background.html"]) {
    assert.ok(names.includes(n), `${n} is missing from the build`);
  }
  rmSync(out, { recursive: true, force: true });
});
