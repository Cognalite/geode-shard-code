import { Button, Notice, useActiveMode, type AutomationRun } from '@geode/ui';
import { HARNESS_NAMES, type HarnessId } from '../shared/types';
import { revealAndSelectThread, useCodeStore } from './store';

interface RunPanelProps {
  run?: AutomationRun;
  runner?: string;
  runnerRef?: Record<string, unknown>;
  active?: boolean;
}

/** Code Mode run panel inside Geode's Automations Run details. */
export default function CodeAutomationRunPanel({ run, runner, runnerRef }: RunPanelProps) {
  const isCodeRun = runner === 'code' || run?.config?.runner === 'code';
  useCodeStore(isCodeRun);
  const { setActiveMode } = useActiveMode();
  if (!isCodeRun) return null;

  const ref = runnerRef ?? run?.runnerRef;
  const threadId = typeof ref?.threadId === 'string' && ref.threadId ? ref.threadId : undefined;
  const harness = typeof ref?.harness === 'string' && ref.harness in HARNESS_NAMES
    ? HARNESS_NAMES[ref.harness as HarnessId]
    : typeof ref?.harness === 'string' ? ref.harness : undefined;
  const bound = ref?.bound === true;
  const needsYou = run?.status === 'running' && run.needsYou === true;

  const openInCode = async () => {
    if (!threadId) return;
    await revealAndSelectThread(threadId);
    setActiveMode('code.code');
  };

  return <section className="cm-auto-run-panel" data-testid="code-automation-run-panel" aria-label="Code Mode session">
    {needsYou && <Notice tone="warn">This Code run is waiting for your approval or input. Open it in Code Mode to respond.</Notice>}
    <div className="cm-auto-run-row">
      <div className="cm-auto-run-info">
        <strong>Code Mode session{harness ? ` · ${harness}` : ''}</strong>
        <small>{bound ? 'Running in bound Code thread.' : 'Unbound run — open in Code Mode to inspect the full timeline or continue the conversation.'}</small>
      </div>
      {threadId && <Button variant={needsYou ? 'primary' : undefined} data-testid="code-open-run-thread" onClick={() => void openInCode()}>Open in Code</Button>}
    </div>
  </section>;
}
