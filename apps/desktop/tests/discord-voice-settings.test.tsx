// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DiscordVoiceSettings } from '../src/components/DiscordVoiceSettings.js';
afterEach(cleanup);
it('prepares local speech once, exposes progress and keeps native call consent explicit', async () => {
  let finish!: (result: any) => void;
  const status = { prepared: false, provider: 'pocket' as const, stt: 'Local Parakeet Ultra (sherpa-onnx)', issues: [] };
  const prepare = vi.fn(({ onProgress }) => { onProgress('restarting'); return new Promise<any>(resolve => { finish = resolve; }); });
  render(<DiscordVoiceSettings disabled={false} gateway={{ status: vi.fn(), check: vi.fn(), configure: vi.fn(), restart: vi.fn(), voice: { status: vi.fn(async () => status), prepare } }} />);
  const user = userEvent.setup();
  const button = await screen.findByRole('button', { name: 'Prepare Discord voice' });
  await user.click(button);
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText('Restarting Hermes messaging…')).toBeTruthy();
  await user.click(button);
  expect(prepare).toHaveBeenCalledTimes(1);
  finish({ voice: { ...status, prepared: true }, gateway: { outcome: 'connected' } });
  await screen.findByText(/Local speech is ready/);
  expect(screen.queryByText('Call connected')).toBeNull();
});
it('explains missing dependencies and prevents preparation before the host is ready', async () => {
  const prepare = vi.fn();
  const status = vi.fn().mockResolvedValueOnce({ prepared:false, provider:null, stt:'Local Parakeet Ultra (sherpa-onnx)', issues:['Install FFmpeg on this host for Discord audio.'] }).mockResolvedValue({prepared:false,provider:'pocket',stt:'Local Parakeet Ultra (sherpa-onnx)',issues:[]});
  render(<DiscordVoiceSettings disabled={false} gateway={{ status: vi.fn(), check: vi.fn(), configure: vi.fn(), restart: vi.fn(), voice: { status, prepare } }} />);
  await screen.findByText(/Install FFmpeg/);
  expect((screen.getByRole('button', { name:'Prepare Discord voice' }) as HTMLButtonElement).disabled).toBe(true);
  await userEvent.setup().click(screen.getByRole('button',{name:'Check voice setup'}));
  await waitFor(() => expect((screen.getByRole('button',{name:'Prepare Discord voice'}) as HTMLButtonElement).disabled).toBe(false));
  expect(prepare).not.toHaveBeenCalled();
});
