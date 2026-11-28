import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

/**
 * Packaging: when installed with `pi install npm:pi-dent-purse`, devDependencies are omitted and
 * the host supplies peer packages via its virtual module map. Every runtime import in `index.ts`
 * and `lib/` must resolve under that layout.
 */

const root = join(import.meta.dirname, "..", "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
  pi?: { extensions?: string[] };
};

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
