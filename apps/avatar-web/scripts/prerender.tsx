import {readFileSync,writeFileSync} from 'node:fs';
import {renderToString} from 'react-dom/server';
import {App} from '../src/App';
const path='dist/index.html';
writeFileSync(path,readFileSync(path,'utf8').replace('<div id="app"></div>',`<div id="app">${renderToString(<App/>)}</div>`));
