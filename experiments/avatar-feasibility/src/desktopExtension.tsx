import type { Root } from 'react-dom/client';
import type { AssistantPresentation } from '@assistant/core/presentation';
import type { ReactNode } from 'react';
import { AvatarPresentation } from './AvatarPresentation.js';
import type { AvatarNavigation } from './surface.js';

export type SharedDesktopMount = (
  container: HTMLElement | null,
  options: { renderPresentation?: (presentation: AssistantPresentation) => ReactNode },
) => Promise<Root | undefined>;

/** The derivative injects upstream mountDesktopApp and invokes it exactly once.
 * Do not import baseline bootstrap alongside this entry.
 */
export function mountAvatarDesktop(
  container: HTMLElement | null,
  mountSharedDesktop: SharedDesktopMount,
  navigation?: AvatarNavigation,
) {
  return mountSharedDesktop(container, {
    renderPresentation: (presentation) => <AvatarPresentation presentation={presentation} navigation={navigation} />,
  });
}

export { AvatarPresentation } from './AvatarPresentation.js';
export { createNativeOverlay } from './nativeOverlay.js';
export { NativeAvatarPresentation } from './NativeAvatarPresentation.js';

export {mountAvatarFrontend,type AvatarFrontendOptions} from './avatarFrontend.js';
