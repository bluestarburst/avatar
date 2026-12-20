import {createRoot} from 'react-dom/client';
import {useLayoutEffect} from 'react';
import {SafeMarkdown} from '@assistant/ui';
import type {RenderAvatarMarkdown} from '../../../../experiments/avatar-feasibility/src/avatarChat.js';

function CommittedMarkdown({value,committed}:{value:string;committed:(value:string)=>void}){
  useLayoutEffect(()=>committed(value),[value,committed]);
  return <SafeMarkdown value={value} className="avatar-markdown"/>;
}

/** Commit detached Markdown before the overlay measures or reveals its bubble. */
export const renderAvatarMarkdown:RenderAvatarMarkdown=(host,committed)=>{
  const root=createRoot(host);
  return {
    update(value){root.render(<CommittedMarkdown value={value} committed={committed}/>);},
    dispose(){root.unmount();},
  };
};
