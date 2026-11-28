import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

/**
 * Packaging: when installed with `pi install npm:pi-dent-purse`, devDependencies are omitted and
 * the host supplies peer packages via its virtual module map. Every runtime import in `index.ts`
 * and `lib/` must name a declared dependency or peer and resolve under that layout.
 */

const root = join(import.meta.dirname, "..", "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  pi?: { extensions?: string[] };
};

/** Recursively collects `.ts` source files (excluding `.d.ts`) under `dir` in sorted order. */
function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) files.push(full);
  }
  return files;
}

/** The package a bare specifier belongs to; `undefined` for relative paths and `node:` builtins. */
function packageName(specifier: string): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("node:")) return undefined;
  const [first = "", second = ""] = specifier.split("/");
  return specifier.startsWith("@") ? `${first}/${second}` : first;
}

test("every runtime import in index.ts and lib/ names a dependencies or peerDependencies package", () => {
  const declared = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ]);
  const sources = [join(root, "index.ts"), ...sourceFiles(join(root, "lib"))];
  for (const source of sources) {
    const text = readFileSync(source, "utf8");
    const valueText = text.replaceAll(
      /\b(?:import|export)\s+type[\s\S]*?from\s*["'][^"']*["']\s*;/g,
      "",
    );
    for (const [, specifier = ""] of valueText.matchAll(
      /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g,
    )) {
      const name = packageName(specifier);
      if (name === undefined) continue;
      assert.ok(
        declared.has(name),
        `${source}: "${specifier}" names "${name}", which is not in dependencies or peerDependencies`,
      );
    }
  }
});

test("entry module loads through pi without development dependencies installed", async (t) => {
  const stage = mkdtempSync(join(tmpdir(), "pi-dent-purse-load-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));

  cpSync(join(root, "package.json"), join(stage, "package.json"));
  cpSync(join(root, "index.ts"), join(stage, "index.ts"));
  cpSync(join(root, "lib"), join(stage, "lib"), { recursive: true });

  const stageModules = join(stage, "node_modules");
  mkdirSync(stageModules);
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const target = join(stageModules, name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(root, "node_modules", name), target, "dir");
  }

  const entries = (manifest.pi?.extensions ?? []).map((entry) => join(stage, entry));
  assert.ok(entries.length > 0, "package.json pi.extensions must declare at least one entry");
  const result = await discoverAndLoadExtensions(entries, stage);
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, entries.length);
});
