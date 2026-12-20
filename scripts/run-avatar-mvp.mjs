#!/usr/bin/env node
import {spawnSync} from 'node:child_process';
import {resolve,join} from 'node:path';
import {existsSync} from 'node:fs';
const args=process.argv.slice(2),index=args.indexOf('--hermes-source');
if(index<0||!args[index+1])throw Error('Pass --hermes-source <installed Hermes release> and --output <receipt.json>');
const python=join(resolve(args[index+1]),'venv','bin','python');
if(!existsSync(python))throw Error('Use an installed Hermes release with its managed Python');
const result=spawnSync(python,['scripts/hermes-companion-e2e.py','--scenario','mvp','--manager-mode','--companion-model','qwen3.5:4b','--worker-model','qwen3.5:9b',...args],{stdio:'inherit'});
if(result.error)throw result.error;
process.exit(result.status??1);
