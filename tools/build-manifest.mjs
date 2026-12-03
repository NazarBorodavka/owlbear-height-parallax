#!/usr/bin/env node
/* Produce the deployable copy of extension/ with a manifest Owlbear can
 * actually resolve.
 *
 * THE PROBLEM THIS SOLVES. Owlbear does not resolve a manifest's icon and
 * popover the way a browser resolves a relative href. It joins them to
 * the ORIGIN the manifest was fetched from, not to the folder the
 * manifest sits in. On a GitHub Pages project site the extension lives at
 *
 *     https://<user>.github.io/<repo>/manifest.json
 *
 * so an entry of "icon.svg" or "/icon.svg" resolves to
 * https://<user>.github.io/icon.svg -- a 404, and the extension appears
 * broken or blank with nothing to say why. Checked against four live
 * Pages-hosted extensions: every one of them carries the repo prefix,
 * either as a full absolute URL or as "/<repo>/icon.svg".
 *
 * The repository's own extension/manifest.json keeps the short root
 * paths, because that is what works under tools/serve.py, where the
 * extension directory IS the web root. This script rewrites them for the
 * deployed copy instead of making the development case carry a hardcoded
 * production URL.
 *
 *     node tools/build-manifest.mjs <baseUrl> [outDir]
 *     node tools/build-manifest.mjs https://user.github.io/repo dist
 */
import {
  cpSync, readFileSync, writeFileSync, rmSync, mkdirSync, readdirSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateManifest } from "./manifest-schema.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..", "extension");

const baseUrl = (process.argv[2] || "").replace(/\/+$/, "");
const outDir = resolve(process.argv[3] || join(HERE, "..", "dist"));

if (!baseUrl) {
  console.error("usage: node tools/build-manifest.mjs <baseUrl> [outDir]");
  process.exit(1);
}
if (!/^https?:\/\//.test(baseUrl)) {
  console.error(`base URL must be absolute, got "${baseUrl}"`);
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
cpSync(SRC, outDir, {
  recursive: true,
  // The tests and their fixtures live beside the code they test; none of
  // it is part of the deployed extension.
  filter: (src) => !src.endsWith(".test.mjs") && !/[\\/]fixtures$/.test(src),
});

/* STAMP EVERY REFERENCE WITH A BUILD ID.
 *
 * GitHub Pages serves with `cache-control: max-age=600`, and a browser
 * will happily keep running a ten-minute-old main.js inside Owlbear's
 * extension iframe. A hard reload of the Owlbear tab does not reliably
 * revalidate a cross-origin iframe's subresources, so "I pushed a fix"
 * and "the fix is running" came apart twice while debugging a failed
 * import -- the deployed file was already correct and the browser was
 * not using it.
 *
 * Adding a content hash to every local reference makes that impossible:
 * a changed file is a changed URL, and a URL the browser has never seen
 * cannot be served from its cache. Unchanged files keep their id and stay
 * cached, which is the point of the header in the first place.
 *
 * The id is also shown in the panel, so "which build am I looking at" is
 * answerable without opening devtools.
 */
const hashOf = (dir) => {
  const h = createHash("sha256");
  for (const e of readdirSync(dir, { withFileTypes: true })
                    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isFile() || e.name === "manifest.json") continue;  // rewritten below
    h.update(e.name).update(readFileSync(join(dir, e.name)));
  }
  return h.digest("hex").slice(0, 8);
};

function stamp(dir, id) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const name = e.name;
    if (!e.isFile() || !/\.(html|js|mjs)$/.test(name)) continue;
    const file = join(dir, name);
    let text = readFileSync(file, "utf8");
    text = text
      /* Script and stylesheet references inside HTML -- but never in an
       * entry page. Those are fetched through the manifest, by a URL
       * that carries no query, so the browser caches them; a stamp
       * written into a cached file is a stale stamp, and pointed at a
       * main.js the browser also had cached. Stamping it achieved
       * exactly nothing, twice. It is left plain, and the build id shown
       * in the panel is what makes its staleness visible instead. */
      .replace(/\b(src|href)="(?!https?:|\/\/|#)([^"?#]+\.(?:js|mjs|css|svg))"/g,
               (_, attr, ref) =>
                 ENTRY_PAGES.has(name) ? `${attr}="${ref}"` : `${attr}="${ref}?v=${id}"`)
      // import ... from "./config.mjs"
      .replace(/from\s+"(\.\/[^"?]+\.m?js)"/g,
               (_, ref) => `from "${ref}?v=${id}"`)
      // asset("height-menu.html"), asset("icon.svg")
      .replace(/asset\("([^"?]+)"\)/g, (_, ref) => `asset("${ref}?v=${id}")`)
      // the id the panel displays
      .replace(/const BUILD_ID = "[^"]*";/, `const BUILD_ID = "${id}";`);
    writeFileSync(file, text);
  }
}

/* The two pages Owlbear fetches through the manifest, rather than
 * through a reference this build controls. Both are reached by a URL with
 * no query string, so the browser caches them, so a stamp written inside
 * them is a stale stamp handed out for ten minutes -- pointing at files
 * the browser had also already cached. See the note in index.html. The
 * MODULES they import are still stamped, which is where it mattered. */
const ENTRY_PAGES = new Set(["index.html", "background.html"]);

const buildId = hashOf(outDir);
stamp(outDir, buildId);

const manifest = JSON.parse(readFileSync(join(SRC, "manifest.json"), "utf8"));
const abs = (p) => `${baseUrl}/${String(p).replace(/^\/+/, "")}`;

manifest.icon = abs(manifest.icon || "icon.svg");
manifest.homepage_url = manifest.homepage_url || baseUrl;
if (manifest.action) {
  manifest.action.icon = abs(manifest.action.icon);
  manifest.action.popover = abs(manifest.action.popover);
}
if (manifest.background_url) manifest.background_url = abs(manifest.background_url);

/* Checked after the rewrite as well as before it: the deploy is the last
 * point at which a manifest Owlbear will refuse can still be stopped.
 * Publishing an invalid one succeeds at every step and fails only when
 * somebody tries to install it. */
const problems = validateManifest(manifest, "built manifest.json");
if (problems.length) {
  console.error("This manifest would be rejected by Owlbear:\n");
  for (const p of problems) console.error("  " + p);
  process.exit(1);
}

writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

console.log(`built ${outDir} (build ${buildId})`);
console.log(`  icon    ${manifest.icon}`);
console.log(`  popover ${manifest.action.popover}`);
console.log(`\nAdd this to Owlbear Rodeo:\n  ${baseUrl}/manifest.json\n`);
