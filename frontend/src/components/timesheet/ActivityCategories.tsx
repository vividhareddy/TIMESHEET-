import { Briefcase, CalendarDays, GraduationCap } from 'lucide-react';
import { cn, formatHours } from '@/utils/format';

export const activityStyles = {
  project: { label: 'Project Work', icon: Briefcase, fill: 'bg-blue-600', heading: 'bg-blue-50 text-blue-800', button: '' },
  training: { label: 'Training', icon: GraduationCap, fill: 'bg-teal-600', heading: 'bg-teal-50 text-teal-800', button: 'border-teal-300 bg-white text-teal-800 hover:bg-teal-100' },
  event: { label: 'Events', icon: CalendarDays, fill: 'bg-purple-600', heading: 'bg-purple-50 text-purple-800', button: 'border-purple-300 bg-white text-purple-800 hover:bg-purple-100' },
} as const;

export type ActivityHours = Record<keyof typeof activityStyles, number>;
export const activityKinds = ['project', 'training', 'event'] as const;

export function CategoryLegend({ hours, className }: { hours: ActivityHours; className?: string }) {
  return (
    <ul aria-label="Category hours" className={cn('flex flex-wrap gap-x-5 gap-y-2 text-sm', className)}>
      {activityKinds.map((kind) => {
        const { fill, label } = activityStyles[kind];
        return (
          <li key={kind} className="inline-flex items-center gap-1.5 text-slate-700">
            <span aria-hidden="true" className={cn('h-2 w-2 rounded-full', fill)} />
            {label} <span className="font-semibold tabular-nums">{formatHours(hours[kind])}</span>
          </li>
        );
      })}
    </ul>
  );
}
