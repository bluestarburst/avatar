import fs from 'node:fs';
import ts from 'typescript';

let serial = 0;
/** Import `src/<name>.ts` as the renderer has it, along with the TypeScript modules it imports. */
export async function loadTs(name) {
  const written = new Map(), stamp = `${process.pid}-${++serial}`;
  const emit = module => {
    if (written.has(module)) return written.get(module).href;
    const file = new URL(`./.${module}-${stamp}.mjs`, import.meta.url);
    written.set(module, file);
    const { outputText } = ts.transpileModule(fs.readFileSync(new URL(`../src/${module}.ts`, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    fs.writeFileSync(file, outputText.replace(/(from\s+['"])\.\/([\w-]+)\.(js|mjs)(['"])/g, (all, open, other, kind, close) =>
      open + (kind === 'mjs' ? `../src/${other}.mjs` : emit(other)) + close));
    return file.href;
  };
  try { return await import(emit(name)); }
  finally { for (const file of written.values()) fs.rmSync(file, { force: true }); }
}
