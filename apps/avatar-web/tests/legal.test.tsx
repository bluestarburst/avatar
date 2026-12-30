import {describe,expect,it} from 'vitest';
import {renderToStaticMarkup} from 'react-dom/server';
import {LegalPage} from '../src/legal/LegalPage';
import type {LegalPageId} from '../src/legal/content';
const html=(page:LegalPageId)=>renderToStaticMarkup(<LegalPage page={page}/>);
describe('store-required pages',()=>{
 it('serves contact details and links between the pages without JavaScript',()=>{
  for(const page of ['privacy','terms','support'] as const){
   const markup=html(page);
   expect(markup).toContain('href="mailto:support@openrtc.app"');
   expect(markup).toContain('Aether Cloud LLC, 5900 Balcones Drive Ste 100, Austin, TX 78731, US');
   for(const path of ['/privacy/','/terms/','/support/'])expect(markup).toContain(`href="${path}"`);
  }
  const terms=html('terms');
  expect(terms).toContain('State of Texas');
  expect(terms).toContain('Travis County, Texas');
 });
 it('tells people how to delete their account and which third parties receive data',()=>{
  const privacy=html('privacy');
  expect(privacy).toContain('Delete account');
  for(const company of ['Firebase','OpenRTC','Cloudflare','Hugging Face'])expect(privacy).toContain(company);
 });
});
