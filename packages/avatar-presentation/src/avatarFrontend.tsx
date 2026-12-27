import {createRoot,type Root} from 'react-dom/client';
import type {ComponentProps} from 'react';
import {NativeAvatarPresentation} from './NativeAvatarPresentation.js';
import './avatarFrontend.css';

export type AvatarFrontendOptions=Omit<ComponentProps<typeof NativeAvatarPresentation>,'externalApproval'|'connected'> & {connected:boolean};

/** Independent frontend using an already attached shared-core presentation client.
 * Imports no desktop shell, account gate, auth, or conversation assembly.
 * Core supplies the SOUL-targeted facade and separate-window navigation.
 * Unmount releases only this view/overlay, never the backend/client.
 */
export function mountAvatarFrontend(container:HTMLElement,options:AvatarFrontendOptions):Root {
  const body=container.ownerDocument.body;
  if(body.dataset.avatarFrontend==='true')throw new Error('Avatar frontend already mounted in this document.');
  const previous=body.dataset.avatarFrontend;
  body.dataset.avatarFrontend='true';
  const root=createRoot(container);
  const unmount=root.unmount.bind(root);
  let mounted=true;
  root.unmount=()=>{
    if(!mounted)return;
    mounted=false;unmount();
    if(previous===undefined)delete body.dataset.avatarFrontend;else body.dataset.avatarFrontend=previous;
  };
  root.render(<NativeAvatarPresentation {...options}/>);
  return root;
}
