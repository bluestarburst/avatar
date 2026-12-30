#!/usr/bin/env node
// Builds and publishes avatar.openrtc.app: the landing and legal pages, and the
// browser controller at /app/, built from the current apps/mobile source.
// Needs a Wrangler login or CLOUDFLARE_API_TOKEN for the account that owns the domain.
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname,resolve} from 'node:path';
import {parseEnv} from 'node:util';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
// The committed public client values override the shell and the local .env.
const env={...process.env,...parseEnv(readFileSync(resolve(root,'.env.example'),'utf8'))};
// pnpm is a .cmd shim on Windows, which needs a shell; no argument here has spaces.
const run=(command,args,cwd=root)=>{const result=spawnSync(command,args,{cwd,env,stdio:'inherit',shell:process.platform==='win32'});if(result.status!==0)throw Error(`${command} ${args.join(' ')} failed`);};
run('pnpm',['build:packages']);
run('pnpm',['--filter','@assistant/avatar-web','test']);
run('pnpm',['--filter','@assistant/avatar-web','build']);
run('pnpm',['--filter','@assistant/avatar-web','check']);
const cwd=resolve(root,'apps/avatar-web');
run('pnpm',['dlx','wrangler@4.141.0','deploy','--env=','--dry-run'],cwd);
if(process.argv.includes('--dry-run'))process.exit(0);
run('pnpm',['dlx','wrangler@4.141.0','deploy','--env=','--keep-vars'],cwd);
run('node',['scripts/verify-avatar-web.mjs']);
