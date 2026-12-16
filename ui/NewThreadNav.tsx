import { NavRow, ShellIcon, useActiveMode, useAppUi, useNavigation } from '@geode/ui';
import { newThread, useCodeStore } from './store';

/** Primary top nav row in Code Mode (replaces "New chat" while Code mode is active). */
export default function NewThreadNav() {
  const { draft, selectedThreadId } = useCodeStore(false);
  const { setActiveMode } = useActiveMode();
  const navigation = useNavigation();
  const appUi = useAppUi();
  const active = navigation.page === 'code.code' && !selectedThreadId && (!draft || !draft.projectId);
  return <NavRow
    data-nav="code-new-thread"
    data-testid="code-new-thread"
    icon={<ShellIcon name="newChat" />}
    label="New thread"
    active={active}
    aria-current={active ? 'page' : undefined}
    onClick={() => {
      newThread(null);
      if (navigation.page !== 'code.code') setActiveMode('code.code');
      appUi.setSidebarOpen(false);
    }}
  />;
}
