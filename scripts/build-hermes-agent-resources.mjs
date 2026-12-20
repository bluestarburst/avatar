// Offline packaging inventory, not a runtime registry. Hermes owns profile sync.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const canonicalText = (value) => value.replace(/\r\n?/g, "\n");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function collect(directory, base, files) {
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error(`Symlink in resource package: ${path}`);
    if (info.isDirectory()) collect(path, base, files);
    else if (info.isFile()) files[relative(base, path).split(sep).join("/")] = canonicalText(readFileSync(path, "utf8"));
  }
  return files;
}

function emit(output, value, stale) {
  const expected = JSON.stringify(value, null, 2) + "\n";
  if (!check) return writeFileSync(output, expected);
  if (canonicalText(readFileSync(output, "utf8")) !== expected) throw new Error(stale);
}

// Agent skills: reviewed upstream skills Hermes syncs into its profiles.
const skillSource = join(root, "apps/desktop/src-tauri/resources/agent-skills");
const skillSources = JSON.parse(readFileSync(join(skillSource, "sources.json"), "utf8"));
const skillFiles = collect(join(skillSource, "external-agent-resources"), skillSource, {});
for (const item of skillSources.sources) {
  const prefix = `external-agent-resources/${item.name}/`;
  if (!/^[a-f0-9]{40}$/.test(item.revision) || !/^[a-f0-9]{64}$/.test(item.originalSha256)) {
    throw new Error(`Missing upstream revision or source hash: ${item.name}`);
  }
  if (!skillFiles[`${prefix}SKILL.md`] || !Object.keys(skillFiles).some(name => name.startsWith(prefix) && name.split("/").at(-1).startsWith("LICENSE"))) {
    throw new Error(`Missing skill or license: ${item.name}`);
  }
}
emit(join(root, "apps/desktop/src-tauri/src/hermes_agent_resources.json"), {
  schema: 1, sources: skillSources.sources, files: skillFiles,
  sha256: Object.fromEntries(Object.entries(skillFiles).map(([name, content]) => [name, sha256(content)])),
}, "Hermes agent resource package is stale; run node scripts/build-hermes-agent-resources.mjs.");
