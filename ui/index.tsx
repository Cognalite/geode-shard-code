import { defineModule, Entry, type UiComponent } from '@geode/ui';
import CodeBar from './CodeBar';
import CodeSettings from './CodeSettings';
import CodeModeHost from './Host';
import CodeJobCard from './JobCard';
import './code-mode.css';

export default defineModule({
  settings: [{ id: 'code', title: 'Code', description: 'Coding harnesses, worktrees, indicators and plan usage.', entry: 'code.settings' }],
  entries: {
    'code.bar': { component: CodeBar, description: 'The chat/code toggle, this chat’s mode badge and the code-view indicators above the composer.' },
    'code.settings': { component: CodeSettings, description: 'Code settings: harnesses, worktrees, indicators and plan usage.' },
  },
  wrap: {
    'composer.root': (Inner: UiComponent) => function CodeComposer(props: Record<string, unknown>) {
      return <><Entry name="code.bar" /><Inner {...props} /></>;
    },
  },
  replace: { 'chat.job-card': CodeJobCard },
  add: [{ to: 'shell.overlays', id: 'host', component: CodeModeHost, order: 60 }],
});
