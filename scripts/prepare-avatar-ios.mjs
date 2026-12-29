#!/usr/bin/env node
// Only the freshly generated Avatar build project is modified.
import {readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {syncIosAppIcons} from './lib/ios-app-icons.mjs';
import {syncIosCallActivity} from './lib/ios-call-activity.mjs';
import {addIosPrivacyManifest} from './lib/ios-privacy-manifest.mjs';
import {addIosPublicKey} from './lib/ios-public-key.mjs';
import {patchIosCallActivity,patchIosCallInfo,patchIosFilesInfo,patchIosSceneManifest,patchIosMainSource,patchIosSystemLibraries} from './ios-generated-project.mjs';
const apple=fileURLToPath(new URL('../apps/mobile/src-tauri/gen/apple/',import.meta.url));
const spec=apple+'project.yml';
const client=process.env.AVATAR_IOS_GOOGLE_CLIENT_ID;
if(!/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(client??''))throw Error('Set AVATAR_IOS_GOOGLE_CLIENT_ID for the Avatar iOS bundle');
let project=readFileSync(spec,'utf8');
const marker=project.match(/^        CFBundleVersion: [^\n]+\n/m)?.[0];
if(!marker)throw Error('Generated project is missing its bundle version');
project=project.replace(/^        GIDClientID:.*\n/gm,'').replace(marker,marker+`        GIDClientID: "${client}"\n`);
const reverse='com.googleusercontent.apps.'+client.replace('.apps.googleusercontent.com','');
project=project.replace(/              - com\.googleusercontent\.apps\.[^\n]+\n/g,'');
if(!project.includes('        CFBundleURLTypes:')){
 project=project.replace(marker,marker+'        CFBundleURLTypes:\n          - CFBundleURLName: openrtc-avatar\n            CFBundleURLSchemes:\n              - openrtc-avatar\n              - openrtc-assistant\n');
}
if(!project.includes('              - openrtc-avatar\n'))throw Error('Generated callback scheme changed');
project=project.replace('              - openrtc-avatar\n',`              - openrtc-avatar\n              - ${reverse}\n`);
const entitlement='    entitlements:\n      path: assistant-mobile_iOS/assistant-mobile_iOS.entitlements\n';
if(!project.includes(entitlement))throw Error('Generated entitlement layout changed');
if(!project.includes('com.apple.developer.applesignin:')){
 project=project.includes(entitlement+'      properties:\n')?project.replace(entitlement+'      properties:\n',entitlement+'      properties:\n        com.apple.developer.applesignin: [Default]\n'):project.replace(entitlement,entitlement+'      properties:\n        com.apple.developer.applesignin: [Default]\n');
}
// Static archives are link inputs, never copy-bundle resources.
const externals=/      - path: Externals\n(?:        excludes:\n          - "\*\*\/\*\.a"\n)*/;
if(!externals.test(project))throw Error('Generated Externals layout changed');
project=project.replace(externals,'      - path: Externals\n        excludes:\n          - "**/*.a"\n');
project=patchIosFilesInfo(patchIosCallInfo(project));
project=patchIosSystemLibraries(patchIosSceneManifest(project));
project=patchIosCallActivity(project);
project=addIosPrivacyManifest(project);
project=addIosPublicKey(project,process.env.VITE_OPENRTC_API_KEY?.trim()??'');
const main=apple+'Sources/assistant-mobile/main.mm';
const workaround=new URL('../apps/mobile/ios/tao-scene-workaround.mm',import.meta.url);
const patchedMain=patchIosMainSource(readFileSync(main,'utf8'),readFileSync(workaround,'utf8'));
writeFileSync(main,patchedMain);
writeFileSync(spec,project);
syncIosAppIcons();
syncIosCallActivity();
execFileSync('xcodegen',['generate','--spec',spec],{cwd:apple,stdio:'inherit'});
