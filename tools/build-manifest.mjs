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
import { cpSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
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
  // The tests live beside the code they test; they are not part of the
  // deployed extension.
  filter: (src) => !src.endsWith(".test.mjs"),
});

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

console.log(`built ${outDir}`);
console.log(`  icon    ${manifest.icon}`);
console.log(`  popover ${manifest.action.popover}`);
console.log(`\nAdd this to Owlbear Rodeo:\n  ${baseUrl}/manifest.json\n`);
