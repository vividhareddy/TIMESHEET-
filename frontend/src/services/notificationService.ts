import type { TimesheetReviewNotification } from '@/types';
import { apiClient, unwrap } from './api';

export const notificationService = {
  list: () => unwrap(apiClient.get<TimesheetReviewNotification[]>('/notifications')),
  setRead: (id: string, read: boolean) =>
    unwrap(apiClient.patch<{ id: string; read: boolean }>(`/notifications/${encodeURIComponent(id)}`, { read })),
};
