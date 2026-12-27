/** Local display deadlines only; canonical conversation history remains source-owned.
 * @param {{now:()=>number,schedule:(fn:()=>void,delay:number)=>unknown,cancel:(timer:unknown)=>void,changed:()=>void}} clock */
export function createMessageHistory(clock){
  /** @type {{id:string,text:string,role:'user'|'assistant',reports?:import('@assistant/core/presentation').MarkdownReport[]}[]} */ let messages=[];
  /** @type {Map<string,string>} */ const seen=new Map();
  /** @type {Map<string,number>} */ const deadlines=new Map();
  /** @type {unknown} */ let timer;
  let key='',initialized=false,reading=false,historyEnabled=true,hoverUntil=0,returnUntil=0,disposed=false;
  function refresh(notify=true){
    if(disposed)return;
    if(timer!==undefined)clock.cancel(timer);timer=undefined;
    const now=clock.now();
    const next=Math.min(...[...deadlines.values(),hoverUntil,returnUntil].filter(at=>at>now));
    if(Number.isFinite(next))timer=clock.schedule(refresh,Math.max(1,next-now));
    if(notify)clock.changed();
  }
  function visibleMessages(){
    if(historyEnabled&&(reading||returnUntil>clock.now()))return messages;
    return messages.slice(-3).filter(message=>(deadlines.get(message.id)??0)>clock.now()||(historyEnabled&&hoverUntil>clock.now()));
  }
  return {
    /** @param {{id:string,text:string,role:'user'|'assistant',reports?:import('@assistant/core/presentation').MarkdownReport[]}[]} next @param {string} conversationKey */
    update(next,conversationKey){
      if(disposed)return;
      if(conversationKey!==key){key=conversationKey;initialized=false;seen.clear();deadlines.clear();messages=[];hoverUntil=0;returnUntil=0;}
      const previousLatest=messages.at(-1)?.id;
      const tail=previousLatest===undefined?-1:next.findIndex(message=>message.id===previousLatest);
      for(const [index,message] of next.entries()){
        const changed=seen.has(message.id)&&seen.get(message.id)!==message.text;
        // Hydration shows only the latest message; prepended history isn't a new reply.
        const arrived=!seen.has(message.id)&&(initialized&&tail>=0?index>tail:index===next.length-1);
        if(changed||arrived){deadlines.set(message.id,clock.now()+30_000);if(!reading)returnUntil=0;}
        seen.set(message.id,message.text);
      }
      const present=new Set(next.map(message=>message.id));
      for(const id of seen.keys())if(!present.has(id)){seen.delete(id);deadlines.delete(id);}
      messages=[...next];initialized=next.length>0||initialized;refresh();
    },
    /** History preference never changes an arriving message's display deadline.
     * @param {boolean} value */
    enabled(value){if(disposed||value===historyEnabled)return;historyEnabled=value;reading=false;returnUntil=0;if(!value)hoverUntil=0;refresh();},
    /** @param {boolean} value */
    read(value){if(disposed||value===reading)return;reading=value;returnUntil=value||!historyEnabled?0:clock.now()+350;refresh();},
    finishReturn(){if(disposed||!returnUntil)return;returnUntil=0;refresh();},
    avatarHover(){
      if(disposed||!historyEnabled)return;
      const before=visibleMessages();hoverUntil=Math.max(hoverUntil,clock.now()+5_000);
      const after=visibleMessages();
      // Native cursor polling extends visibility without rebuilding unchanged rows.
      refresh(before.length!==after.length||before.some((message,index)=>message.id!==after[index]?.id));
    },
    clearAvatarHover(){hoverUntil=0;refresh();},
    get reading(){return reading;},
    get hovering(){return historyEnabled&&hoverUntil>clock.now();},
    get returning(){return !reading&&returnUntil>clock.now();},
    get messages(){
      return visibleMessages();
    },
    dispose(){disposed=true;if(timer!==undefined)clock.cancel(timer);seen.clear();deadlines.clear();messages=[];},
  };
}
