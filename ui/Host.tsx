// Always mounted (`shell.overlays`): loads the saved view, follows Code Mode signals, registers
// this Shard's mark for new chats while the code view is on, and draws the Changes widget.
import { useEffect } from 'react';
import { useConnection, useModuleEvent, useNewChatMark } from '@geode/ui';
import ChangesWidget from './Changes';
import { invalidate, setCodeState, useCodeState, useRouteCall, type CodeState } from './store';

export default function CodeModeHost() {
  const state = useCodeState();
  const call = useRouteCall();
  const connection = useConnection();
  useNewChatMark(state.loaded && state.view === 'code');
  useEffect(() => {
    if (connection !== 'connected') return;
    let live = true;
    call<Pick<CodeState, 'shardId' | 'label' | 'view' | 'indicators'>>('/state').then(value => {
      if (live) setCodeState({ loaded: true, shardId: value.shardId, label: value.label, view: value.view, indicators: value.indicators, error: undefined });
    }, error => { if (live) setCodeState({ error: error instanceof Error ? error.message : 'Code Mode is unavailable.' }); });
    return () => { live = false; };
  }, [call, connection]);
  useModuleEvent('view', data => { const view = (data as { view?: string } | null)?.view; if (view === 'chat' || view === 'code') setCodeState({ view }); });
  useModuleEvent('settings', async () => {
    const value = await call<Pick<CodeState, 'indicators'>>('/state');
    setCodeState({ indicators: value.indicators });
  });
  useModuleEvent('git', () => invalidate('/git'));
  useModuleEvent('delegations', () => { invalidate('/delegations'); invalidate('/git'); });
  return <ChangesWidget />;
}
