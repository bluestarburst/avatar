import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertAsset } from "../check-model-assets.mjs";

test("runtime files and model metadata can ship, nested weights cannot", t => {
  const root = mkdtempSync(join(tmpdir(), "avatar-assets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "voice", "assets");
  mkdirSync(dir, { recursive: true });
  for (const file of ["ort.wasm", "models.json", "wave.fbx"]) writeFileSync(join(dir, file), "runtime");
  assertAsset(root);
  for (const file of ["model.GGUF", "model.safetensors", "a.onnx.data", "voice.npz", "person.vrm", "model.bin.gz", "part.pt"]) {
    const path = join(dir, file);
    writeFileSync(path, "placeholder");
    assert.throws(() => assertAsset(root), /On-demand/);
    rmSync(path);
  }
  for (const data of [Buffer.from("GGUF"), Buffer.from("\x93NUMPY", "latin1"), Buffer.from([2,0,0,0,0,0,0,0,123,125])]) {
    writeFileSync(join(dir, "renamed.dat"), data);
    assert.throws(() => assertAsset(root), /Model data/);
  }
});
