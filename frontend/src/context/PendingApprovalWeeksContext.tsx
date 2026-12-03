import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import type { Timesheet } from '@/types';
import { useApiQuery } from '@/hooks/useApiQuery';
import { approvalService } from '@/services';
import { groupByWeek } from '@/utils/approvalWeeks';
import type { ApprovalItem } from '@/types/api';

const Context = createContext<{
  weeks: ApprovalItem[][] | undefined;
  refresh: () => void;
} | null>(null);

export function PendingApprovalWeeksProvider({ enabled, timesheets, children }: {
  enabled: boolean;
  timesheets: Timesheet[];
  children: ReactNode;
}) {
  const { data, reload } = useApiQuery(() => enabled ? approvalService.list({ status: 'pending' }) : Promise.resolve([]), [enabled, timesheets]);
  const weeks = useMemo(() => data && groupByWeek(data.filter((item) => item.entry.status === 'pending')), [data]);

  useEffect(() => {
    if (!enabled) return;
    const refreshVisible = () => { if (document.visibilityState === 'visible') reload(); };
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    const poll = window.setInterval(refreshVisible, 30_000);
    return () => {
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
      window.clearInterval(poll);
    };
  }, [enabled, reload]);

  return <Context.Provider value={{ weeks, refresh: reload }}>{children}</Context.Provider>;
}

export function usePendingApprovalWeeks() {
  const value = useContext(Context);
  if (!value) throw new Error('Pending approval weeks require AppDataProvider');
  return value;
}
