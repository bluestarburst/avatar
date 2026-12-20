import {afterEach,describe,expect,it,vi} from 'vitest';
import {cleanup,render,screen,waitFor} from '@testing-library/react';
import {App} from '../src/App';
import {avatarDownloads,RELEASE_REPO} from '../src/releases';
const release={tag_name:'v0.1.0',draft:false,prerelease:false,assets:[{name:'Avatar_0.1.0_aarch64.dmg',size:1024,browser_download_url:`https://github.com/${RELEASE_REPO}/releases/download/v0.1.0/Avatar_0.1.0_aarch64.dmg`},{name:'Avatar_0.1.0_x64-setup.exe',size:2048,browser_download_url:`https://github.com/${RELEASE_REPO}/releases/download/v0.1.0/Avatar_0.1.0_x64-setup.exe`},{name:'latest.json',size:10,browser_download_url:`https://github.com/${RELEASE_REPO}/releases/download/v0.1.0/latest.json`}]};
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
describe('Avatar download trust boundary',()=>{
 it('accepts Avatar installers only and rejects another product, host, draft, and empty file',()=>{
  expect(avatarDownloads(release).map(d=>d.platform)).toEqual(['macos','windows']);
  const mac={...release,assets:[release.assets[0]]};
  for(const rejected of [{...mac,draft:true},{...mac,prerelease:true},{...mac,assets:[{...mac.assets[0],name:'Avatar_0.0.9_aarch64.dmg',browser_download_url:mac.assets[0].browser_download_url.replace('_0.1.0_','_0.0.9_')}]},{...mac,tag_name:'avatar-v0.1.0'},{...mac,assets:[{...mac.assets[0],size:0}]},{...mac,assets:[{...mac.assets[0],browser_download_url:mac.assets[0].browser_download_url.replace(RELEASE_REPO,'bluestarburst/openrtc-avatar-releases')}]},{...mac,assets:[{...mac.assets[0],browser_download_url:mac.assets[0].browser_download_url.replace('github.com','example.com')}]}])expect(avatarDownloads(rejected)).toEqual([]);
 });
 it('offers an actual installer link after discovery',async()=>{
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(JSON.stringify(release),{status:200})));
  render(<App/>);expect((await screen.findByRole('link',{name:'Download for Apple silicon'})).getAttribute('href')).toBe(release.assets[0].browser_download_url);
  expect(screen.getByRole('link',{name:'Download for Windows'}).getAttribute('href')).toBe(release.assets[1].browser_download_url);
 });
 it('keeps a useful page with no installer when discovery fails',async()=>{
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('',{status:404})));
  render(<App/>);await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('being qualified'));
  expect(screen.queryByRole('link',{name:'Download for Apple silicon'})).toBeNull();expect(screen.getByRole('button',{name:'Download coming soon'}).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('link',{name:'Release notes'}).getAttribute('href')).toBe(`https://github.com/${RELEASE_REPO}/releases`);
 });
});
