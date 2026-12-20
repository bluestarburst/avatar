import {useEffect,useState,type ComponentType} from 'react';
import {
 Activity,ArrowDownToLine,ArrowRight,AudioLines,Bot,Cpu,ExternalLink,Globe,HardDriveDownload,KeyRound,
 Laptop,Monitor,Phone,Route,ShieldCheck,Smartphone,Sparkles,Users,Waypoints,type LucideProps,
} from 'lucide-react';
import {avatarDownloads,RELEASE_REPO,RELEASES_URL,type AvatarDownload} from './releases';

type Icon=ComponentType<LucideProps>;
const WEB_APP='/app/';

const moments:[Icon,string,string,string][]=[
 [Monitor,'8:40 am','At your desk','Plan the week with Avatar on your computer. Hermes researches, drafts and remembers what matters.'],
 [Smartphone,'12:15 pm','On the go','Open your phone and the same thread is waiting. Keep typing, or start a call and just talk.'],
 [Globe,'6:30 pm','Anywhere else','On a borrowed laptop, sign in to the web app and carry on in the browser.'],
];
const pillars:[Icon,string,string][]=[
 [Waypoints,'One conversation','Every device keeps the full history, signed by the device that wrote it. Write offline, and it syncs when you reconnect.'],
 [Sparkles,'One memory','Memory and skills live in Hermes on your computers, so the assistant you talk to knows the same things on every device.'],
 [KeyRound,'Settings that follow you','Profiles and model setups reach every device. Your cloud provider keys travel sealed to each of your computers.'],
];
const hostFeatures:[Icon,string,string][]=[
 [KeyRound,'Join by signing in','Sign in on a new computer and it pairs with your other devices on its own. No codes to copy.'],
 [Route,'Choose where each profile runs','Run Research on the workstation with the big GPU, keep Avatar on your laptop, or let any computer take the work.'],
 [HardDriveDownload,'Manage any host from anywhere','Install engines, download models and watch progress on any computer, right from your phone.'],
 [Activity,'Recovers on its own','Offline hosts show their last known state. When they come back, they catch up and repair themselves without your help.'],
];
const hosts:{icon:Icon;name:string;detail:string;role:string;model?:string;online:boolean}[]=[
 {icon:Monitor,name:'Studio PC',detail:'Windows · 24 GB GPU',role:'Research · Builder',model:'Qwen4 35B-A3B',online:true},
 {icon:Laptop,name:'MacBook Pro',detail:'macOS · 48 GB unified',role:'Avatar',model:'Qwen3.8 27B',online:true},
 {icon:Smartphone,name:'Phone',detail:'Controller',role:'Chat · Voice calls',online:true},
 {icon:Globe,name:'Browser',detail:'Controller',role:'Last seen 2 hours ago',online:false},
];
const features:[Icon,string,string][]=[
 [Bot,'Hermes at the core','Avatar is built on Hermes: its agent loop, memory, skills, scheduled jobs and computer use. You get the whole agent, not a wrapper.'],
 [AudioLines,'Natural speech','Local text-to-speech reads replies aloud in smooth, continuous chunks, and local speech recognition takes your dictation.'],
 [Phone,'Voice calls','Start a hands-free call from your phone or desktop and just talk. Interrupt any time; Avatar stops and listens.'],
 [Users,'Profiles','Avatar, Research, Builder and Orchestrator come built in. Make your own, each with its own instructions, model and computer.'],
 [Cpu,'Your models, managed','Run local models with Ollama or llama.cpp, or bring your own cloud keys. Auto setup picks models that fit your GPU, and Dynamic mode adapts to the memory that is free.'],
 [ShieldCheck,'Approvals on every device','When Hermes needs permission, the request reaches whichever device you have. Allow it once, for the session, or always.'],
];
const platforms:{icon:Icon;name:string;status:string;href?:string}[]=[
 {icon:Monitor,name:'macOS',status:'Desktop host'},
 {icon:Monitor,name:'Windows',status:'Desktop host'},
 {icon:Globe,name:'Web',status:'Open the web app',href:WEB_APP},
 {icon:Smartphone,name:'iOS',status:'Coming soon'},
 {icon:Smartphone,name:'Android',status:'Coming soon'},
 {icon:Monitor,name:'Linux',status:'Coming soon'},
];
const questions:[string,string][]=[
 ['Do I need a powerful computer?','No. Avatar runs local models when your computer has the memory for them, and cloud models through your own provider accounts when it does not. Auto setup recommends models from the memory your GPU actually has.'],
 ['What happens when one of my computers is offline?','Your conversation is stored on every device, so you can keep reading and writing. A profile can run on any online computer you allow, and offline computers catch up when they return.'],
 ['Who can see my conversations?','Only the devices you have signed in to your account. Each entry is signed by the device that wrote it, and devices sync over authenticated OpenRTC connections.'],
 ['Can I use Avatar without installing anything?','You need one computer running the desktop host; it does the work. After that, any browser can open the web app and join the same conversation.'],
];

export function App(){
 const[downloads,setDownloads]=useState<AvatarDownload[]>([]),[state,setState]=useState('checking');
 useEffect(()=>{const abort=new AbortController();void fetch(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest`,{signal:abort.signal,headers:{Accept:'application/vnd.github+json'}}).then(async r=>{if(!r.ok)throw Error();const files=avatarDownloads(await r.json());setDownloads(files);setState(files.length?'ready':'unavailable');}).catch(()=>{if(!abort.signal.aborted)setState('unavailable');});return()=>abort.abort();},[]);
 return <>
  <a className="skip-link" href="#main">Skip to content</a>
  <header className="site-header">
   <a href="/" className="wordmark" aria-label="Avatar home"><img className="brand-icon" src="/favicon.svg" width="30" height="30" alt="" aria-hidden="true"/>avatar</a>
   <nav aria-label="Main"><a href="#everywhere">Everywhere</a><a href="#computers">Your computers</a><a href="#features">Features</a><a href="#download">Download</a></nav>
   <a className="button button--ghost header-cta" href={WEB_APP}>Open web app</a>
  </header>
  <main id="main">
   <section className="hero">
    <div className="hero-copy">
     <p className="eyebrow">A personal AI, powered by Hermes</p>
     <h1>One assistant.<br/>Every device you own.</h1>
     <p className="lede">Avatar runs on your computers and comes with you to your phone and browser. The same conversation, the same memory and the same agent, wherever you pick it up.</p>
     <div className="hero-actions"><a href="#download" className="button button--primary"><ArrowDownToLine size={18} aria-hidden="true"/>Get Avatar</a><a href={WEB_APP} className="button button--secondary">Open in your browser<ArrowRight size={18} aria-hidden="true"/></a></div>
     <p className="subtle">Desktop host for macOS and Windows. Connect from any browser.</p>
    </div>
    <ContinuityStage/>
   </section>

   <section id="everywhere" className="section everywhere">
    <div className="section-intro"><p className="eyebrow">One system, everywhere</p><h2>Pick up exactly where you left off.</h2><p>There is no separate desktop assistant and phone assistant. Every device you sign in to joins one system with one conversation and one memory, so Avatar is with you wherever you are.</p></div>
    <ol className="timeline">{moments.map(([I,time,place,text])=><li key={place}><div className="moment-head"><span className="moment-icon"><I size={20} aria-hidden="true"/></span><span className="moment-time">{time}</span></div><h3>{place}</h3><p>{text}</p></li>)}</ol>
    <div className="pillars">{pillars.map(([I,title,text])=><article key={title}><I size={22} aria-hidden="true"/><h3>{title}</h3><p>{text}</p></article>)}</div>
   </section>

   <section id="computers" className="section computers">
    <div className="computers-inner">
     <div className="computers-copy">
      <p className="eyebrow">Cross-device host management</p>
      <h2>All your computers. One assistant.</h2>
      <p className="computers-lede">Each desktop and laptop becomes a host that does the work. Manage all of them from whichever device is in your hand.</p>
      <ul className="host-features">{hostFeatures.map(([I,title,text])=><li key={title}><span className="host-feature-icon"><I size={20} aria-hidden="true"/></span><div><h3>{title}</h3><p>{text}</p></div></li>)}</ul>
     </div>
     <DevicesPanel/>
    </div>
   </section>

   <section id="features" className="section features">
    <div className="section-intro"><p className="eyebrow">Everything in one place</p><h2>A complete assistant, not just a chat box.</h2><p>Talk, delegate and approve from one conversation. Hermes does the work on your own hardware.</p></div>
    <div className="feature-grid">{features.map(([I,title,text])=><article key={title}><span className="feature-icon"><I size={22} aria-hidden="true"/></span><h3>{title}</h3><p>{text}</p></article>)}</div>
   </section>

   <section className="privacy">
    <div><h3>Runs on your hardware</h3><p>Your computers do the work. Phones and browsers are remote controls for the same assistant.</p></div>
    <div><h3>Only your devices</h3><p>Devices join by signing in to your account, and only they can read and write your history.</p></div>
    <div><h3>Your models, your keys</h3><p>Use local models or your own cloud provider accounts, and switch whenever you like.</p></div>
   </section>

   <section id="download" className="section download-section">
    <div className="download-copy"><p className="eyebrow">Get started</p><h2>Install once. Use it everywhere.</h2><p>Install the desktop host on a computer, then sign in from your phone or any browser with the same account. Add more computers whenever you like.</p></div>
    <div className="download-card">
     <h3>Avatar for desktop</h3>
     <p role="status">{state==='checking'?'Checking release availability…':state==='ready'?`Version ${downloads[0].version}`:'The public preview is being qualified. A download will appear here when it is signed and released.'}</p>
     <div className="download-actions">{downloads.map(d=><a key={d.name} href={d.url} className="button button--primary"><ArrowDownToLine size={18} aria-hidden="true"/>Download {d.platform==='macos'?'for Apple silicon':'for Windows'}</a>)}{!downloads.length&&<button type="button" className="button button--secondary" disabled>Download coming soon</button>}</div>
     <a className="text-link" href={RELEASES_URL} target="_blank" rel="noopener noreferrer">Release notes<ExternalLink size={15} aria-hidden="true"/></a>
    </div>
    <ul className="platform-grid" aria-label="Platforms">{platforms.map(({icon:I,name,status,href})=><li key={name} className={href?'platform platform--live':'platform'}><I size={20} aria-hidden="true"/><span className="platform-name">{name}</span>{href?<a href={href}>{status}</a>:<span className="platform-status">{status}</span>}</li>)}</ul>
   </section>

   <section className="section questions"><h2>A few things to know</h2>{questions.map(([q,a])=><details key={q}><summary>{q}</summary><p>{a}</p></details>)}</section>
  </main>
  <footer><span className="footer-brand"><img className="brand-icon" src="/favicon.svg" width="26" height="26" alt="" aria-hidden="true"/>Avatar by OpenRTC</span><nav aria-label="Footer"><a href={WEB_APP}>Web app</a><a href={RELEASES_URL} target="_blank" rel="noopener noreferrer">Releases</a><a href="https://openrtc.app/" target="_blank" rel="noopener noreferrer">OpenRTC</a></nav></footer>
 </>;
}

/** The same thread on a desktop and a phone: one conversation, two windows onto it. */
function ContinuityStage(){
 return <div className="stage" role="img" aria-label="The same Avatar conversation open on a desktop and a phone, synced across three devices">
  <div className="stage-desktop" aria-hidden="true">
   <div className="window-bar"><span/><span/><span/><p>Avatar · Studio PC</p></div>
   <div className="window-body">
    <div className="window-side"><b>Profiles</b><span className="side-item side-item--active">Avatar</span><span className="side-item">Research</span><span className="side-item">Builder</span><span className="side-item">Orchestrator</span></div>
    <div className="window-chat">
     <p className="bubble bubble--user">Find a quiet place to work near the station tomorrow.</p>
     <p className="bubble bubble--agent">Three cafés near the station have outlets and open early. Want me to hold one in your calendar?</p>
     <p className="bubble bubble--user bubble--synced">Yes, the second one at 9.</p>
     <p className="bubble bubble--agent bubble--typing"><span/><span/><span/></p>
    </div>
   </div>
  </div>
  <div className="stage-phone" aria-hidden="true">
   <div className="phone-notch"/>
   <p className="phone-title">Avatar</p>
   <p className="bubble bubble--agent">Three cafés near the station have outlets and open early…</p>
   <p className="bubble bubble--user bubble--synced">Yes, the second one at 9.</p>
   <p className="bubble bubble--agent bubble--typing"><span/><span/><span/></p>
   <div className="phone-composer"><span>Message</span><Phone size={14}/></div>
  </div>
  <p className="stage-chip stage-chip--sync" aria-hidden="true"><i/>Synced on 3 devices</p>
  <p className="stage-chip stage-chip--host" aria-hidden="true"><Cpu size={14}/>Running on Studio PC</p>
 </div>;
}

function DevicesPanel(){
 return <div className="devices" role="img" aria-label="A devices panel listing two computer hosts, a phone and a browser, with a model downloading on one host">
  <div className="devices-head" aria-hidden="true"><b>Devices</b><span>4 on your account</span></div>
  <ul aria-hidden="true">{hosts.map(({icon:I,name,detail,role,model,online})=><li key={name}>
   <span className="device-icon"><I size={18}/></span>
   <div className="device-main"><b>{name}</b><span>{detail}</span></div>
   <div className="device-meta"><span className={online?'status status--on':'status'}>{online?'Online':'Offline'}</span><span>{model??role}</span></div>
  </li>)}</ul>
  <div className="devices-job" aria-hidden="true"><div><b>Downloading Gemma 4 12B</b><span>Studio PC · started from your phone</span></div><span className="job-pct">62%</span><div className="job-bar"><i/></div></div>
 </div>;
}
