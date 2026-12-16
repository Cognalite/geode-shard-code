import { useCallback, useEffect, useState } from 'react';
import { useConnection, useModuleEvent, useModuleRoute } from '@geode/ui';
import type { StatusBadgeState, ThreadRecord } from '../shared/types';
import { EMPTY_BADGE, badgeLabel, computeStatusBadge } from './state';
import { readJson } from './store';

export default function CodeStatusBadge() {
  const route = useModuleRoute('/threads');
  const connection = useConnection();
  const [badge, setBadge] = useState<StatusBadgeState>(EMPTY_BADGE);
  useEffect(() => {
    let live = true;
    route(undefined, '/threads?includeChildren=1')
      .then(response => readJson<{ threads: ThreadRecord[] }>(response))
      .then(({ threads }) => { if (live) setBadge(computeStatusBadge(threads)); })
      .catch(() => {});
    return () => { live = false; };
  }, [route, connection]);
  useModuleEvent('code:status', useCallback((data: unknown) => { if (data && typeof data === 'object') setBadge(data as StatusBadgeState); }, []));
  const label = badgeLabel(badge);
  if (!label) return null;
  return <span className="cm-status-dot" data-tone={badge.needsYou ? 'attention' : badge.running ? 'running' : 'unread'} title={label}>
    <span className="sr-only">{label}</span>
  </span>;
}
