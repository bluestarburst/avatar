import type { AssistantPresentation, AssistantPresentationSnapshot } from '@assistant/core/presentation';
import { mountAvatarSurface } from './surface.js';
import './style.css';
import './fixture.css';

// Explicit visual fixtures only. Never starts a host, transport, model or session.
let snapshot: AssistantPresentationSnapshot = {
  contractVersion: 1,
  workspace: { conversations: [], projections: {}, drafts: {}, outbox: [], errors: [] },
  activity: { phase: 'idle', conversationId: null, runId: null },
  capabilities: { cancelRun: false },
};
const listeners = new Set<() => void>();
const fixture: AssistantPresentation = {
  getSnapshot: () => snapshot,
  subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  async dispatch() { throw new Error('Visual fixture only. Connect the shared Assistant controller to send messages.'); },
};
const app = document.getElementById('app')!;
const fixtureBar = document.createElement('aside');
fixtureBar.className = 'fixture-bar';
fixtureBar.innerHTML = '<label>Visual fixture <select aria-label="Preview Assistant activity"><option>idle</option><option>thinking</option><option>working</option><option>approval</option><option>error</option></select></label><span>No agent connected</span>';
document.body.prepend(fixtureBar);
fixtureBar.querySelector('select')!.addEventListener('change', (event) => {
  snapshot = { ...snapshot, activity: { ...snapshot.activity, phase: (event.target as HTMLSelectElement).value as AssistantPresentationSnapshot['activity']['phase'] } };
  for (const listener of listeners) listener();
});
const surface = mountAvatarSurface(app, fixture, {
  openChat() { window.alert('Visual fixture only. The shared shell opens canonical chat.'); },
  openApproval() { window.alert('Visual fixture only. The shared shell opens canonical approval details.'); },
});
window.addEventListener('pagehide', () => surface.dispose(), { once: true });
// Explicit local QA route; Vite removes this branch from production builds.
if (import.meta.env.DEV && new URLSearchParams(location.search).get('qa') === 'cc0') {
  void fetch('/qa-model.vrm').then(async (response) => {
    if (!response.ok) throw new Error('Local QA model is unavailable.');
    const file = new File([await response.arrayBuffer()], 'HairSample_Female.vrm');
    await surface.loadModel(file);
  }).catch((error) => { app.querySelector('[data-notice]')!.textContent = error instanceof Error ? error.message : 'Local QA model failed to load.'; });
}
