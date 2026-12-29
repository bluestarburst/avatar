import {readFileSync,writeFileSync} from 'node:fs';
import type {ReactElement} from 'react';
import {renderToString} from 'react-dom/server';
import {App} from '../src/App';
import {LegalPage} from '../src/legal/LegalPage';
const pages:[string,ReactElement][]=[
 ['dist/index.html',<App/>],
 ['dist/privacy/index.html',<LegalPage page="privacy"/>],
 ['dist/terms/index.html',<LegalPage page="terms"/>],
 ['dist/support/index.html',<LegalPage page="support"/>],
];
for(const [path,page] of pages){
 const html=readFileSync(path,'utf8');
 if(!html.includes('<div id="app"></div>'))throw Error(`${path} has no empty root to prerender into`);
 writeFileSync(path,html.replace('<div id="app"></div>',()=>`<div id="app">${renderToString(page)}</div>`));
}
