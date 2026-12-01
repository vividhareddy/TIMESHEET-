import type { Employee, TimesheetReviewNotification } from '@/types';
import { badRequest, notFound, route } from '../http';
import { db } from './scope';

function list(employee: Employee): TimesheetReviewNotification[] {
  const data = db();
  const projects = new Map(data.projects.map((project) => [project.id, project.name]));
  return data.timesheets.filter((sheet) => sheet.employeeId === employee.id).flatMap((sheet) => {
    const seen = new Set<string>();
    return sheet.history.flatMap((event): TimesheetReviewNotification[] => {
      if (event.action === 'submitted' || event.action === 'resubmitted' || event.action === 'reopened') seen.clear();
      if (event.action === 'returned' && event.projectId) seen.delete(event.projectId);
      if (!event.projectId || (event.action !== 'approved' && event.action !== 'rejected')) return [];
      if (seen.has(event.projectId)) return [];
      seen.add(event.projectId);
      return [{
        id: event.id,
        projectName: projects.get(event.projectId) ?? 'Project no longer available',
        weekStart: sheet.weekStart,
        status: event.action,
        at: event.at,
        comment: event.comment ?? null,
        read: data.reviewNotificationReads?.[event.id] ?? false,
      }];
    });
  }).sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
}

export const notificationRoutes = [
  route('GET', '/notifications', (req) => list(req.user!)),
  route('PATCH', '/notifications/:id', (req) => {
    const id = req.params.id!;
    const read = req.body?.read;
    if (typeof read !== 'boolean') throw badRequest('Provide a read status.');
    if (!list(req.user!).some((notification) => notification.id === id)) throw notFound('Notification');
    const data = db();
    data.reviewNotificationReads ??= {};
    data.reviewNotificationReads[id] = read;
    return { id, read };
  }),
];
