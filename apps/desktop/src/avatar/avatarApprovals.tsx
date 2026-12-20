import {createRoot} from 'react-dom/client';
import ApprovalCard from '@assistant/beautiful-ui/primitives/ApprovalCard';
import type {RenderAvatarApproval} from '../../../../experiments/avatar-feasibility/src/avatarApproval.js';

/** Presentation only; the existing surface and canonical owner settle decisions. */
export const renderAvatarApproval:RenderAvatarApproval=host=>{
  const root=createRoot(host);
  return {update(card){root.render(<ApprovalCard liveApproval={card}/>);},dispose(){root.unmount();}};
};
