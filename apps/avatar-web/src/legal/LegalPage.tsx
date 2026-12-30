import {CONTACT_EMAIL,EFFECTIVE_DATE,legalPages,type LegalPageId} from './content';

/** Static page: prerendered, and complete without JavaScript. */
export function LegalPage({page}:{page:LegalPageId}){
 const {eyebrow,title,intro,dated,sections}=legalPages[page];
 return <>
  <a className="skip-link" href="#main">Skip to content</a>
  <header className="site-header">
   <a href="/" className="wordmark" aria-label="Avatar home"><img className="brand-icon" src="/favicon.svg" width="30" height="30" alt="" aria-hidden="true"/>avatar</a>
  </header>
  <main id="main">
   <section className="legal">
    <p className="eyebrow">{eyebrow}</p>
    <h1>{title}</h1>
    <p className="legal-intro">{intro}</p>
    {dated&&<p className="subtle">Effective {EFFECTIVE_DATE}</p>}
    {sections.map(({title:heading,paragraphs,items})=><section key={heading}>
     <h2>{heading}</h2>
     {items&&paragraphs?.[0]?.endsWith(':')?<><p>{linked(paragraphs[0])}</p><List items={items}/></>:<>{items&&<List items={items}/>}{paragraphs?.map(text=><p key={text}>{linked(text)}</p>)}</>}
    </section>)}
   </section>
  </main>
  <SiteFooter/>
 </>;
}

function List({items}:{items:string[]}){return <ul>{items.map(item=><li key={item}>{linked(item)}</li>)}</ul>;}

function linked(text:string){
 return text.split(CONTACT_EMAIL).flatMap((part,index)=>index?[<a key={index} href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>,part]:[part]);
}

export function SiteFooter(){
 return <footer><span className="footer-brand"><img className="brand-icon" src="/favicon.svg" width="26" height="26" alt="" aria-hidden="true"/>Avatar by OpenRTC · © 2026 Aether Cloud LLC</span><nav aria-label="Footer"><a href="/app/">Web app</a><a href="https://github.com/bluestarburst/openrtc-assistant-releases/releases" target="_blank" rel="noopener noreferrer">Releases</a><a href="/support/">Support</a><a href="/privacy/">Privacy</a><a href="/terms/">Terms</a><a href="https://openrtc.app/" target="_blank" rel="noopener noreferrer">OpenRTC</a></nav></footer>;
}
