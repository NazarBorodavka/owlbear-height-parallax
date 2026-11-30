/* Owlbear's own limits on a manifest, checked here rather than
 * discovered in the "Add a custom extension" dialog.
 *
 * These are enforced by the host when the manifest is added, and the
 * failure is a toast that names one field and nothing else -- so a
 * manifest can be published, fetched successfully, and still refuse to
 * install, with the deploy pipeline reporting complete success. That is
 * exactly what happened with a 161-character description.
 *
 * Shared by tools/build-manifest.mjs (which refuses to build) and
 * extension/manifest.test.mjs (which fails the suite, so it is caught
 * before a push rather than after a deploy).
 */
export const LIMITS = {
  name: 45,
  description: 128,
  version: 16,
};

export function validateManifest(m, where = "manifest.json") {
  const problems = [];
  const bad = (msg) => problems.push(`${where}: ${msg}`);

  if (!m || typeof m !== "object") return [`${where}: is not an object`];

  for (const field of ["name", "version"]) {
    if (typeof m[field] !== "string" || !m[field].trim()) {
      bad(`"${field}" is required`);
    }
  }
  if (m.manifest_version !== 1) bad(`"manifest_version" must be 1`);

  for (const [field, max] of Object.entries(LIMITS)) {
    const v = m[field];
    if (typeof v === "string" && v.length > max) {
      bad(`"${field}" is ${v.length} characters; Owlbear allows ${max}`
          + `\n    ${JSON.stringify(v)}`);
    }
  }

  const a = m.action;
  if (a) {
    if (typeof a.popover !== "string" || !a.popover) bad(`action.popover is required`);
    if (typeof a.title === "string" && a.title.length > LIMITS.name) {
      bad(`"action.title" is ${a.title.length} characters; Owlbear allows ${LIMITS.name}`);
    }
  }

  /* Owlbear joins these to the ORIGIN it fetched the manifest from, not
   * to the manifest's folder, so anything without a leading slash or a
   * scheme silently resolves to garbage. */
  for (const [label, value] of [
    ["icon", m.icon], ["action.icon", a && a.icon],
    ["action.popover", a && a.popover], ["background_url", m.background_url],
  ]) {
    if (typeof value === "string" && value && !/^(https?:\/\/|\/)/.test(value)) {
      bad(`"${label}" is "${value}" - it must start with "/" or "https://", `
          + `because Owlbear joins it to the origin rather than to this file`);
    }
  }
  return problems;
}
