// Builds dist-extension-chrome/, an unpacked Manifest V3 extension for
// Chromium and Chromium-based browsers such as Helium: a copy of extension/
// with manifest.chrome.json renamed to manifest.json and the Firefox-only
// files left out. Load the directory at chrome://extensions -> Load unpacked.
import { copyFile, cp, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "extension");
const out = path.join(root, "dist-extension-chrome");

// Files that only matter to the Firefox (MV2) build and its AMO upload.
const omitted = new Set([".amo-upload-uuid", "README.md", "manifest.chrome.json"]);

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const entry of await readdir(source, { withFileTypes: true })) {
  if (omitted.has(entry.name)) continue;
  await cp(path.join(source, entry.name), path.join(out, entry.name), { recursive: true });
}
await copyFile(path.join(source, "manifest.chrome.json"), path.join(out, "manifest.json"));
console.log(`built ${path.relative(root, out)}/ (manifest v3, unpacked)`);
