/* The manifest is published by CI and only validated by Owlbear at the
 * moment someone pastes the URL into "Add a custom extension" -- so
 * without this it is possible to deploy green and still have an
 * extension that refuses to install. Which happened: a 161-character
 * description, rejected by a toast naming only that field.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateManifest, LIMITS } from "../tools/manifest-schema.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(HERE, "manifest.json"), "utf8"));

test("the manifest is within Owlbear's limits", () => {
  const problems = validateManifest(manifest);
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("the limits themselves are the ones Owlbear enforces", () => {
  // Written down so that a future change to one of these is a deliberate
  // edit rather than a silent drift.
  assert.deepEqual(LIMITS, { name: 45, description: 128, version: 16 });
});

test("a manifest that would be rejected is caught here first", () => {
  const tooLong = { ...manifest, description: "x".repeat(129) };
  assert.ok(validateManifest(tooLong).some((p) => /description.*129/.test(p)));

  // The path rule, which fails as a 404 rather than as a message.
  const relative = { ...manifest, action: { ...manifest.action, popover: "index.html" } };
  assert.ok(validateManifest(relative).some((p) => /must start with/.test(p)));
});
