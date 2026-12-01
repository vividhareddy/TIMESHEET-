import { Link } from 'react-router-dom';
import type { Notification } from '@/types';
import { cn } from '@/utils/format';

const toneDot = { info: 'bg-brand-500', warning: 'bg-amber-500', success: 'bg-emerald-500', danger: 'bg-rose-500' };

export function NotificationRow({ item, onOpen, setRead, className }: {
  item: Notification;
  onOpen?: () => void;
  setRead: (id: string, read: boolean) => Promise<void>;
  className: string;
}) {
  const review = item.review;
  const content = (
    <>
      <span className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', review?.read ? 'bg-slate-300' : toneDot[item.tone])} />
      <span className="min-w-0">
        <span className={cn('block text-sm text-slate-800', review?.read ? 'font-normal' : 'font-medium')}>{item.title}</span>
        <span className={cn('block text-xs text-slate-500', review ? 'whitespace-pre-wrap break-words' : 'line-clamp-2')}>{item.description}</span>
      </span>
    </>
  );
  const bodyClass = cn('flex min-w-0 flex-1 gap-3', className);
  if (!review) return <Link to={item.to} onClick={onOpen} className={bodyClass}>{content}</Link>;

  return (
    <div className="flex items-start">
      {item.to ? (
        <Link to={item.to} onClick={() => { onOpen?.(); if (!review.read) void setRead(review.id, true); }} className={bodyClass}>{content}</Link>
      ) : (
        <div className={bodyClass}>{content}</div>
      )}
      <button
        type="button"
        onClick={() => void setRead(review.id, !review.read)}
        aria-label={`Mark ${item.title} as ${review.read ? 'unread' : 'read'}`}
        className="my-3 mr-4 shrink-0 rounded px-1 text-xs text-brand-700 hover:bg-brand-50"
      >
        {review.read ? 'Mark unread' : 'Mark read'}
      </button>
    </div>
  );
}
