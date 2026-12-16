import { defineModule } from '@geode/ui';
import CodeAutomationRunPanel from './AutomationRunPanel';
import CodeAutomationSettings from './AutomationSettings';
import { CodeClisSettings, CodeGeneralSettings, CodeGitSettings } from './CodeSettings';
import NewThreadNav from './NewThreadNav';
import CodeSearch from './Search';
import CodeSidebar from './Sidebar';
import CodeStatusBadge from './StatusBadge';
import CodeSurface from './Surface';

export default defineModule({
  entries: {
    'code.new-thread': { component: NewThreadNav, description: 'New thread primary sidebar nav row in Code Mode.' },
    'code.sidebar': { component: CodeSidebar, description: 'Code Mode sidebar: Projects, Recents and Settled.' },
    'code.surface': { component: CodeSurface, description: 'Code Mode thread view: timeline, pending cards and composer.' },
    'code.status-badge': { component: CodeStatusBadge, description: 'Quiet Code activity dot on the mode switcher.' },
    'code.search': { component: CodeSearch, description: 'Ctrl+K search over Code threads and projects.' },
    'code.settings-general': { component: CodeGeneralSettings, description: 'Default CLI and Geode Connectors access for Code Mode.' },
    'code.settings-clis': { component: CodeClisSettings, description: 'Coding CLI readiness, models, reasoning effort, permissions, and launch options.' },
    'code.settings-git': { component: CodeGitSettings, description: 'Worktree location, branch prefix, and automatic cleanup for Code Mode.' },
    'code.automation-settings': { component: CodeAutomationSettings, description: 'Code Mode task settings for Automations.' },
    'code.automation-run-panel': { component: CodeAutomationRunPanel, description: 'Code Mode session link and Needs-you banner in Automation run details.' },
  },
  modes: [{
    id: 'code',
    label: 'Code',
    primaryAction: 'code.new-thread',
    sidebar: 'code.sidebar',
    surface: 'code.surface',
    statusBadge: 'code.status-badge',
    search: 'code.search',
  }],
  add: [
    { to: 'automations.task-settings', id: 'automation-settings', component: CodeAutomationSettings },
    { to: 'automations.run-panels', id: 'automation-run-panel', component: CodeAutomationRunPanel },
  ],
  settings: [
    {
      id: 'general',
      title: 'General',
      description: 'Default CLI and Geode Connectors access.',
      icon: 'sliders',
      chrome: 'section',
      entry: 'code.settings-general',
    },
    {
      id: 'clis',
      title: 'CLIs',
      description: 'Configure Claude Code, Codex, and Antigravity models, effort, permissions, and launch options.',
      icon: 'cpu',
      chrome: 'bare',
      entry: 'code.settings-clis',
    },
    {
      id: 'git',
      title: 'Git & Worktrees',
      description: 'Worktree location, branch naming, and cleanup defaults.',
      icon: 'layers',
      chrome: 'section',
      entry: 'code.settings-git',
    },
  ],
  styles: ['ui/styles.css'],
});
