import { useMemo } from 'react';
import { Icon, SearchDialog, SettingsIcon, useActiveMode, useAppUi, useNavigation, useShardSettings, type SearchItem } from '@geode/ui';
import { CodeIcon } from './icons';
import { newThread, selectThread, useCodeStore } from './store';

export default function CodeSearch({ open, onClose }: { open: boolean; onClose(): void }) {
  const { data } = useCodeStore();
  const appUi = useAppUi();
  const navigation = useNavigation();
  const { setActiveMode } = useActiveMode();
  const openSettings = useShardSettings();

  const items = useMemo<SearchItem[]>(() => {
    if (!open) return [];
    const projectNames = new Map(data.projects.map(p => [p.id, p.name]));
    return [
      ...data.threads.filter(t => !t.parentThreadId && !t.automationHidden).map(t => ({
        id: `thread:${t.id}`,
        title: t.title,
        detail: [t.needsYou ? 'Needs you' : t.status === 'running' ? 'Running' : null, t.projectId ? projectNames.get(t.projectId) ?? 'Recents' : 'Recents', t.settledAt ? 'Settled' : null, t.worktreeBranch].filter(Boolean).join(' · '),
        icon: <CodeIcon />,
      })),
      ...data.projects.map(p => ({ id: `project:${p.id}`, title: p.name, detail: `New thread · ${p.path}`, icon: <SettingsIcon name="folder" /> })),
      { id: 'action:new-thread', title: 'New thread', detail: 'Start a fresh Code Mode thread', icon: <Icon name="plus" /> },
      { id: 'action:settings', title: 'Code settings', detail: 'Configure General, CLIs, and Git & Worktrees', icon: <CodeIcon /> },
    ];
  }, [open, data.threads, data.projects]);

  const choose = (id: string) => {
    const sep = id.indexOf(':');
    const kind = id.slice(0, sep), value = id.slice(sep + 1);
    if (kind === 'action') {
      if (value === 'settings') { onClose(); openSettings(); return; }
      newThread(null);
    } else if (kind === 'thread') selectThread(value);
    else newThread(value);
    if (navigation.page !== 'code.code') setActiveMode('code.code');
    appUi.setSidebarOpen(false);
    onClose();
  };
  return <SearchDialog open={open} items={items} noun="threads, projects and actions" onSelect={choose} onClose={onClose} />;
}
