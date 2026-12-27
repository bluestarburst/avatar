import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const app = fileURLToPath(new URL('..', import.meta.url));
const upstream = process.env.ASSISTANT_CORE_SOURCE_ROOT
  ? resolve(process.env.ASSISTANT_CORE_SOURCE_ROOT) : resolve(app, '../..');
const presentation = join(upstream, 'packages/core/src/presentation.ts');
if (!existsSync(presentation)) throw new Error('Shared presentation export is absent. Integrate the core-owner change, or explicitly select its reviewed worktree with ASSISTANT_CORE_SOURCE_ROOT.');
const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: upstream, encoding: 'utf8' });
if (head.status !== 0) throw new Error('Assistant source must be a pinned Git checkout.');
console.log(`Type checking against Assistant ${head.stdout.trim()} at ${upstream}`);
console.log(`Presentation source SHA-256 ${createHash('sha256').update(readFileSync(presentation)).digest('hex')}`);
const dirty = spawnSync('git', ['status', '--porcelain', '--', 'packages/core/src/presentation.ts'], { cwd: upstream, encoding: 'utf8' });
if (dirty.stdout.trim()) console.log('Development source is uncommitted; this check does not qualify a release tuple.');
const directory = mkdtempSync(join(tmpdir(), 'avatar-check-'));
try {
  const config = join(directory, 'tsconfig.json');
  writeFileSync(config, JSON.stringify({
    extends: join(app, 'tsconfig.json'),
    compilerOptions: { baseUrl: app, paths: { '@assistant/core/presentation': [presentation] } },
    include: [join(app, 'src')],
  }));
  const result = spawnSync(process.execPath, [join(app, 'node_modules/typescript/bin/tsc'), '--project', config], { cwd: app, stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} finally { rmSync(directory, { recursive: true, force: true }); }
