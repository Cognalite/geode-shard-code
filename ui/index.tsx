import { defineModule, Entry, useCurrentChat, type UiComponent } from '@geode/ui';
import CodeBar from './CodeBar';
import CodeSettings from './CodeSettings';
import CodeModeHost from './Host';
import CodeJobCard from './JobCard';
import './code-mode.css';

export default defineModule({
  settings: [{ id: 'code', title: 'Code', description: 'Harnesses, orchestrator, worktrees and composer indicators.', entry: 'code.settings' }],
  entries: {
    'code.bar': { component: CodeBar, description: 'New-chat Chat/Code mode toggle below the composer, and the Code indicator and git/delegation bar above the composer on code chats.' },
    'code.settings': { component: CodeSettings, description: 'Code settings: harnesses, orchestrator, worktrees and composer indicators.' },
  },
  wrap: {
    'composer.root': (Inner: UiComponent) => function CodeComposer(props: Record<string, unknown>) {
      const { chat } = useCurrentChat();
      return chat
        ? <><Entry key="code-bar" name="code.bar" /><Inner key="composer" {...props} /></>
        : <><Inner key="composer" {...props} /><Entry key="code-bar" name="code.bar" /></>;
    },
  },
  replace: { 'chat.job-card': CodeJobCard },
  add: [{ to: 'shell.overlays', id: 'host', component: CodeModeHost, order: 60 }],
});
