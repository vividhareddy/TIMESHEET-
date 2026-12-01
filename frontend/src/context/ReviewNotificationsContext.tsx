import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { TimesheetReviewNotification } from '@/types';
import { notificationService } from '@/services/notificationService';
import { useToast } from './ToastContext';

interface ReviewNotifications {
  reviews: TimesheetReviewNotification[];
  refreshReviews: () => Promise<void>;
  setReviewRead: (id: string, read: boolean) => Promise<void>;
}

const Context = createContext<ReviewNotifications | null>(null);

export function ReviewNotificationsProvider({ children }: { children: ReactNode }) {
  const [reviews, setReviews] = useState<TimesheetReviewNotification[]>([]);
  const inFlight = useRef<Promise<void> | null>(null);
  const writes = useRef(new Set<string>());
  const toast = useToast();
  const refreshReviews = useCallback(() => {
    if (inFlight.current) return inFlight.current;
    const request = notificationService.list().then((items) => {
      if (inFlight.current === request) setReviews(items);
    }).catch(() => {
      // Alerts are supplementary. Keep existing reminders available during a request failure.
    }).finally(() => {
      if (inFlight.current === request) inFlight.current = null;
    });
    inFlight.current = request;
    return request;
  }, []);

  const setReviewRead = useCallback(async (id: string, read: boolean) => {
    if (writes.current.has(id)) return;
    writes.current.add(id);
    try {
      const saved = await notificationService.setRead(id, read);
      // An earlier list response may reflect the old read status.
      inFlight.current = null;
      setReviews((items) => items.map((item) => item.id === saved.id ? { ...item, read: saved.read } : item));
      void refreshReviews();
    } catch {
      toast.error('Could not update notification');
    } finally {
      writes.current.delete(id);
    }
  }, [refreshReviews, toast]);

  useEffect(() => {
    void refreshReviews();
    return () => { inFlight.current = null; };
  }, [refreshReviews]);

  return <Context.Provider value={{ reviews, refreshReviews, setReviewRead }}>{children}</Context.Provider>;
}

export function useReviewNotifications(): ReviewNotifications {
  const context = useContext(Context);
  if (!context) throw new Error('Review notifications require AppDataProvider');
  return context;
}
