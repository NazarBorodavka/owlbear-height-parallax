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

  /* index.html deliberately carries NO stamp. It is fetched through the
   * manifest's popover URL, which has no query, so the browser caches it
   * for as long as Pages asks -- and a stale copy would then request the
   * old stamped main.js, which it also has cached. That is how the first
   * version of this quietly achieved nothing. It busts main.js at
   * runtime instead, and main.js re-points the stylesheet. */
  assert.doesNotMatch(read(out, "index.html"), /src="[^"]*\?v=/);
  assert.doesNotMatch(read(out, "index.html"), /href="style\.css\?v=/);

  /* And the bootstrap must stay an EXTERNAL file. The same code inline
   * loads fine in a bare browser and silently does nothing inside
   * Owlbear, whose extension iframe blocks inline scripts: the panel
   * renders, the stylesheet applies, and no script ever runs. */
  assert.match(read(out, "index.html"), /<script type="module" src="boot\.js"><\/script>/,
               "the bootstrap must be loaded by src, never inline");
  assert.doesNotMatch(read(out, "index.html"), /<script(?![^>]*\bsrc=)/,
                      "index.html must contain no inline script");
  assert.match(read(out, "boot.js"), /import\(`\.\/main\.js\?v=\$\{Date\.now\(\)\}`\)/,
               "boot.js must cache-bust main.js at runtime");

  /* boot.js must import the SDK STATICALLY, and from the identical URL
   * main.js uses. Two separate reasons, both of which fail silently:
   *
   * static, because the SDK's message bus only hears Owlbear's one-shot
   * OBR_READY if it exists when that message arrives -- loading the SDK
   * behind two serial fetches leaves the panel waiting forever;
   *
   * identical, because module records are keyed by resolved URL, so a
   * different specifier would give main.js a second, unconnected SDK. */
  const sdkIn = (f) => [...read(out, f)
    .matchAll(/["'`](https:\/\/cdn\.jsdelivr\.net\/npm\/@owlbear-rodeo\/sdk@[^"'`]+)["'`]/g)]
    .map((m) => m[1]);
  assert.match(read(out, "boot.js"), /^import "https:\/\/cdn\.jsdelivr\.net\/npm\/@owlbear-rodeo\/sdk@[^"]+";$/m,
               "boot.js must import the SDK statically");
  assert.deepEqual([...new Set([...sdkIn("boot.js"), ...sdkIn("main.js")])].length, 1,
    `boot.js and main.js must name the same SDK URL, got `
    + `${JSON.stringify([...new Set([...sdkIn("boot.js"), ...sdkIn("main.js")])])}`);
  for (const dep of ["config.mjs", "visibility.mjs", "uvtt.mjs"]) {
    assert.match(read(out, "main.js"),
      new RegExp(`from "\\./${dep.replace(".", "\\.")}\\?v=${id}"`), dep);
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
  for (const f of ["main.js", "index.html", "boot.js", "height-menu.js",
                   "height-menu.html", "config.mjs", "visibility.mjs",
                   "uvtt.mjs"]) {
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
  for (const n of ["manifest.json", "index.html", "boot.js", "main.js", "style.css",
                   "icon.svg", "config.mjs", "visibility.mjs", "uvtt.mjs",
                   "height-menu.html", "height-menu.js"]) {
    assert.ok(names.includes(n), `${n} is missing from the build`);
  }
  rmSync(out, { recursive: true, force: true });
});
