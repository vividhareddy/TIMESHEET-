import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Activity, CalendarClock, CheckCircle2, Clock, Copy, Hourglass, Info, Lock, RotateCcw, Save, Send, Target, Undo2 } from 'lucide-react';
import type { ISODate, TimesheetEntry } from '@/types';
import { useAppData } from '@/context/AppDataContext';
import { useToast } from '@/context/ToastContext';
import { useCurrentUser, useLookups } from '@/hooks/useLookups';
import { addDays, currentWeekStart, DAY_SHORT, formatDateTime, formatShort, formatWeekRange, startOfWeek } from '@/utils/date';
import { formatHours, percent, sum } from '@/utils/format';
import {
  allocationsForWeek,
  computeOvertime,
  dailyTotals,
  deriveTimesheetStatus,
  halfDayHours,
  isEntryLocked,
  weekExpectations,
} from '@/utils/timesheet';
import { PageHeader, Alert, ProgressBar } from '@/components/common/Misc';
import { Card, CardHeader, CardBody } from '@/components/common/Card';
import { Button } from '@/components/common/Button';
import { StatCard } from '@/components/common/StatCard';
import { StatusBadge } from '@/components/common/Badge';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { Select, Toggle } from '@/components/forms/FormControls';
import { TimesheetGrid } from '@/components/timesheet/TimesheetGrid';
import { WeekNavigator } from '@/components/timesheet/WeekNavigator';
import { ApprovalHistory } from '@/components/timesheet/ApprovalHistory';
import { Modal } from '@/components/common/Modal';
import { API_MODE } from '@/services/config';
import { timesheetService, type ActivityTimesheet, type ManualActivityEntry, type ManualActivityKind, type TrainingSource } from '@/services/timesheetService';
import { activityKinds, activityStyles, CategoryLegend, type ActivityHours } from '@/components/timesheet/ActivityCategories';
import { TimesheetCorrectionAlert } from '@/components/timesheet/TimesheetCorrectionAlert';
import { WeeklyProgressSummary } from '@/components/timesheet/WeeklyProgressSummary';

const emptyActivities: ManualActivityEntry[] = [];

function sameEntries(a: TimesheetEntry[], b: TimesheetEntry[]) {
  return (
    JSON.stringify(a.map((e) => [e.projectId, e.hours, e.entryTypes, e.tasks])) ===
    JSON.stringify(b.map((e) => [e.projectId, e.hours, e.entryTypes, e.tasks]))
  );
}

export function MyTimesheetPage() {
  const user = useCurrentUser();
  const { timesheets, allocations, leaves, projects, settings, policy, saveTimesheet, refresh } = useAppData();
  const { calendarOf, project, projectName } = useLookups();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const weekStart: ISODate = params.get('week') ? startOfWeek(params.get('week')!) : currentWeekStart();
  const setWeek = (w: ISODate) => setParams(w === currentWeekStart() ? {} : { week: w });

  const calendar = calendarOf(user);
  const timesheet = timesheets.find((t) => t.employeeId === user.id && t.weekStart === weekStart);
  const weekAllocs = useMemo(() => allocationsForWeek(allocations, user.id, weekStart), [allocations, user.id, weekStart]);
  const days = useMemo(() => weekExpectations(user, calendar, leaves, weekStart), [user, calendar, leaves, weekStart]);
  const expected = sum(days.map((d) => d.expected));

  /** Rows = saved entries + any allocated project not yet on the sheet. */
  const baseline = useMemo<TimesheetEntry[]>(() => {
    const saved = timesheet?.entries ?? [];
    const missing = weekAllocs
      .filter((a) => !saved.some((e) => e.projectId === a.projectId))
      .map<TimesheetEntry>((a) => ({ projectId: a.projectId, hours: Array(7).fill(0), entryTypes: Array(7).fill('regular'), description: '', tasks: [], status: 'draft' }));
    return [...saved, ...missing];
  }, [timesheet, weekAllocs]);

  const [entries, setEntries] = useState<TimesheetEntry[]>(baseline);
  const [activityAccess, setActivityAccess] = useState(false);
  const [activityWeek, setActivityWeek] = useState<{ week: string; sheet?: ActivityTimesheet; baseline: ManualActivityEntry[]; entries: ManualActivityEntry[] }>();
  const [editor, setEditor] = useState<{ kind: ManualActivityKind; entryId?: string; name: string; description: string; source: TrainingSource }>();
  const currentActivityWeek = activityWeek?.week === weekStart ? activityWeek : undefined;
  const manual = currentActivityWeek?.entries ?? emptyActivities;
  const [invalid, setInvalid] = useState<Set<string>>(new Set());
  const [showWeekendToggle, setShowWeekend] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState<'save' | 'submit' | null>(null);
  /** Day-index -> projectId: which project the employee chose for a day whose overtime spans more than one project. */
  const [otProjectChoice, setOtProjectChoice] = useState<Record<number, string>>({});

  useEffect(() => {
    setEntries(baseline);
    setInvalid(new Set());
    setOtProjectChoice({});
  }, [baseline]);

  useEffect(() => {
    if (API_MODE !== 'api') return;
    let active = true;
    timesheetService.activityAccess().then(({ enabled }) => {
      if (active) setActivityAccess(enabled === true);
    }).catch(() => {
      if (active) setActivityAccess(false);
    });
    return () => { active = false; };
  }, [user.id]);

  useEffect(() => {
    setEditor(undefined);
    if (!activityAccess) return;
    let cancelled = false;
    timesheetService.activityList(weekStart).then(([sheet]) => {
      const rows = sheet?.entries.filter((entry): entry is ManualActivityEntry => entry.activityKind === 'training' || entry.activityKind === 'event') ?? [];
      if (!cancelled) setActivityWeek({ week: weekStart, sheet, baseline: rows, entries: rows });
    }).catch(() => {
      if (!cancelled) setActivityWeek(undefined);
    });
    return () => { cancelled = true; };
  }, [activityAccess, weekStart]);

  const changeManual = (update: (current: ManualActivityEntry[]) => ManualActivityEntry[]) => {
    setActivityWeek((current) => current?.week === weekStart ? { ...current, entries: update(current.entries) } : current);
  };
  const updateManual = (row: ManualActivityEntry) => changeManual((current) => current.map((entry) => entry.entryId === row.entryId ? row : entry));
  const combined = [...entries, ...manual];
  const savedSheet = currentActivityWeek?.sheet ?? timesheet;
  const status = deriveTimesheetStatus(savedSheet);
  const submittedStatuses = (currentActivityWeek?.sheet?.entries ?? [])
    .filter((entry) => entry.status !== 'draft');
  const approvedActivityLock = submittedStatuses.length > 0 && submittedStatuses.every((entry) => entry.status === 'approved');
  const dirty = !sameEntries(entries, baseline) || (currentActivityWeek !== undefined && JSON.stringify(manual) !== JSON.stringify(currentActivityWeek.baseline));
  const totals = dailyTotals(combined);
  const categories: ActivityHours | undefined = activityAccess ? {
    project: sum(entries.map((entry) => sum(entry.hours))),
    training: sum(manual.filter((entry) => entry.activityKind === 'training').map((entry) => sum(entry.hours))),
    event: sum(manual.filter((entry) => entry.activityKind === 'event').map((entry) => sum(entry.hours))),
  } : undefined;
  const total = sum(totals);
  const editable = entries.filter((e) => !isEntryLocked(e.status));
  const allLocked = combined.length > 0 && combined.every((entry) => isEntryLocked(entry.status) || (approvedActivityLock && entry.projectId === undefined));
  const isFuture = weekStart > currentWeekStart();
  const weekReadOnly = !!busy || (activityAccess && (!currentActivityWeek || isFuture || weekStart < addDays(currentWeekStart(), -14)));
  const activityReadOnly = weekReadOnly || approvedActivityLock;
  const saveActivity = () => {
    if (!editor || activityReadOnly) return;
    const { kind, entryId, source } = editor;
    const name = editor.name.trim();
    const description = editor.description.trim();
    if (!name || !description) return;
    const prior = manual.find((entry) => entry.entryId === entryId);
    const fields = prior ?? { entryId: crypto.randomUUID(), hours: Array(7).fill(0), entryTypes: Array(7).fill('regular'), tasks: [], status: 'draft' as const };
    const row: ManualActivityEntry = kind === 'training'
      ? { ...fields, activityKind: kind, trainingSource: source, name, description }
      : { ...fields, activityKind: kind, trainingSource: undefined, name, description };
    if (prior) updateManual(row);
    else changeManual((current) => [...current, row]);
    setEditor(undefined);
  };
  const acceptingProjectIds = useMemo(() => new Set(projects.filter((p) => p.overtimeAccepted).map((p) => p.id)), [projects]);
  const overtime = computeOvertime(entries, weekStart, calendar, policy, otProjectChoice, acceptingProjectIds);
  /** Days whose overtime could come from more than one project accepting it — these get a picker. A
   * project that doesn't accept overtime is never offered as a choice. */
  const ambiguousOtDays = useMemo(
    () =>
      overtime.byDay
        .map((hours, i) => ({ i, hours, candidates: entries.filter((e) => (e.hours[i] ?? 0) > 0 && acceptingProjectIds.has(e.projectId)) }))
        .filter((d) => d.hours > 0 && d.candidates.length > 1),
    [overtime.byDay, entries, acceptingProjectIds],
  );
  const hasWeekendHours = combined.some((e) => (e.hours[5] ?? 0) + (e.hours[6] ?? 0) > 0);
  const showWeekend = showWeekendToggle || hasWeekendHours;
  const halfDay = halfDayHours(user, calendar);
  const savedEntries = [...(savedSheet?.entries ?? []), ...(savedSheet?.activities ?? [])];
  const hasRejection = savedEntries.some((entry) => entry.status === 'rejected');
  const returnedWithComments = combined.filter((entry) => entry.status === 'returned' && entry.managerComment);
  const previous = timesheets.find((t) => t.employeeId === user.id && t.weekStart === addDays(weekStart, -7));

  const validate = (): boolean => {
    if (total <= 0) {
      toast.warning('No hours entered', activityAccess ? 'Enter your working hours before submitting.' : 'Enter your project hours before submitting.');
      return false;
    }
    if (totals.some((t) => t > 24)) {
      toast.error('Invalid daily total', 'A day cannot exceed 24 hours.');
      return false;
    }
    if (total < expected) {
      toast.error('Below expected hours', `You've logged ${formatHours(total)} of the ${formatHours(expected)} expected this week (adjusted for leave/holidays). Enter at least ${formatHours(expected - total)} more before submitting.`);
      return false;
    }
    if (settings.requireDescription) {
      const missing = editable.filter((e) => sum(e.hours) > 0 && e.tasks.length === 0).map((e) => e.projectId);
      if (missing.length) {
        setInvalid(new Set(missing));
        toast.warning('At least one task required', `Add at least one task for ${missing.map((m) => projectName(m)).join(', ')}.`);
        return false;
      }
    }
    // A project's Overtime Acceptance setting can change after an 'overtime' entry was saved — re-checked
    // here (and again by the server) so a now-disallowed entry is never silently submitted.
    const notAccepted = editable.find((e) => e.entryTypes?.some((t, i) => t === 'overtime' && (e.hours[i] ?? 0) > 0) && !project(e.projectId)?.overtimeAccepted);
    if (notAccepted) {
      toast.error('Overtime not permitted', `You are not permitted to claim overtime for ${projectName(notAccepted.projectId)}. Please select another work type or contact your Project Manager.`);
      return false;
    }
    return true;
  };

  const persist = async (submit: boolean) => {
    if (activityAccess && !currentActivityWeek) return;
    setBusy(submit ? 'submit' : 'save');
    try {
      if (currentActivityWeek) {
        const sheet = await timesheetService.saveActivities({
          activities: true, weekStart, entries: approvedActivityLock ? entries : combined,
          removedEntryIds: approvedActivityLock ? [] : currentActivityWeek.baseline.filter((entry) => !manual.some((row) => row.entryId === entry.entryId)).map((entry) => entry.entryId),
          overtimeProjectChoice: submit ? otProjectChoice : undefined,
        }, submit);
        const rows = sheet.entries.filter((entry): entry is ManualActivityEntry => entry.activityKind === 'training' || entry.activityKind === 'event');
        setActivityWeek((current) => current?.week === weekStart ? { week: weekStart, sheet, baseline: rows, entries: rows } : current);
        await refresh('timesheets', ...(submit ? ['overtime'] as const : []));
      } else await saveTimesheet(weekStart, entries, submit, submit ? otProjectChoice : undefined);
      setConfirm(false);
      toast.success(
        submit ? 'Timesheet submitted' : 'Draft saved',
        submit ? (currentActivityWeek ? 'Your activities are awaiting review.' : 'Each project manager has been notified to review their entries.') : `Week of ${formatWeekRange(weekStart)}.`,
      );
    } catch (err) {
      toast.error('Could not save timesheet', err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(null);
    }
  };

  const copyPrevious = () => {
    if (!previous) return;
    setEntries((rows) =>
      rows.map((r) => {
        if (isEntryLocked(r.status)) return r;
        const prev = previous.entries.find((p) => p.projectId === r.projectId);
        if (!prev) return r;
        const prevTypes = prev.entryTypes?.length === 7 ? prev.entryTypes : Array(7).fill('regular');
        // Do not copy hours, entry types, or tasks into holidays / non-working days.
        const entryTypes = prevTypes.map((t, i) => (days[i].working ? t : 'regular'));
        const tasks = prev.tasks.filter((t) => days[t.day]?.working && (entryTypes[t.day] === 'regular' || entryTypes[t.day] === 'overtime')).map((t) => ({ ...t, id: crypto.randomUUID() }));
        const hours = prev.hours.map((h, i) => {
          if (!days[i].working) return 0;
          if (entryTypes[i] === 'half_day') return halfDay; // recomputed for this week's schedule
          if (entryTypes[i] === 'leave' || entryTypes[i] === 'holiday') return 0;
          return h;
        });
        return { ...r, hours, entryTypes, tasks };
      }),
    );
    toast.info('Copied previous week', 'Review the hours and tasks before saving.');
  };

  return (
    <div>
      <PageHeader
        title="My Timesheet"
        description={activityAccess ? 'Record hours for assigned projects, training, and company events.' : 'Record actual hours worked on each allocated project. Use 0.5-hour increments, and log tasks to describe the work.'}
        actions={<WeekNavigator weekStart={weekStart} onChange={setWeek} />}
      />

      {/* Status banner */}
      <div className="mb-5 space-y-3">
        {approvedActivityLock && (
          <Alert tone="info" icon={Lock} title="Approved timesheet locked">
            Training and Events are locked until an administrator reopens this week.
          </Alert>
        )}
        {activityAccess && !currentActivityWeek && (
          <Alert tone="info" icon={Info} title="Loading work activities">
            If the activities do not load, refresh the page before editing this week.
          </Alert>
        )}
        {hasRejection && <TimesheetCorrectionAlert key={weekStart} entries={savedEntries} projectName={projectName} />}
        {!hasRejection && status === 'returned' && (
          <Alert tone="violet" icon={Undo2} title="Returned for correction">
            <ul className="mt-1 space-y-1">
              {returnedWithComments.map((e) => (
                <li key={e.projectId ?? e.entryId}>
                  <span className="font-medium">{e.projectId !== undefined ? projectName(e.projectId) : e.name}:</span> {e.managerComment}
                </li>
              ))}
            </ul>
            <p className="mt-1">Unlocked entries can be corrected and resubmitted. Approved entries stay locked.</p>
          </Alert>
        )}
        {(status === 'submitted' || status === 'partially_approved') && (
          <Alert tone="info" icon={Lock} title={status === 'submitted' ? 'Submitted — awaiting approval' : 'Partially approved'}>
            Submitted on {savedSheet?.submittedAt ? formatDateTime(savedSheet.submittedAt) : '—'}. Entries are locked until they are approved, returned or reopened.
          </Alert>
        )}
        {status === 'approved' && (
          <Alert tone="success" icon={CheckCircle2} title="Timesheet approved">
            {activityAccess ? 'All work activities for this week have been approved.' : 'All project entries for this week have been approved.'}
          </Alert>
        )}
        {!calendar && (
          <Alert tone="warning" icon={Info} title="No holiday calendar assigned">
            Expected hours use a Monday–Friday schedule without holidays until an administrator assigns your calendar.
          </Alert>
        )}
        {weekAllocs.length === 0 && (
          <Alert tone="warning" icon={Info} title="No project allocations for this week">
            You have no active allocations between {formatWeekRange(weekStart)}. {activityAccess ? 'You can still log Training and Events.' : 'Contact your resource manager if this is incorrect.'}
          </Alert>
        )}
      </div>

      {/* Summary */}
      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <StatCard label="Status" value={<StatusBadge status={status} />} icon={Activity} tone="slate" />
        <StatCard label="Weekly target" value={formatHours(user.weeklyCapacity)} icon={Target} tone="slate" />
        <StatCard label="Expected" value={formatHours(expected)} icon={CalendarClock} tone="blue" hint="After holidays / leave" />
        <StatCard label="Entered" value={formatHours(total)} icon={Clock} tone={total > expected ? 'amber' : 'green'} />
        <StatCard
          label={total > expected ? 'Additional hours' : 'Remaining'}
          value={total > expected ? `+${formatHours(total - expected)}` : formatHours(Math.max(0, expected - total))}
          icon={Hourglass}
          tone={total > expected ? 'amber' : 'slate'}
        />
      </div>

      {/* Compact weekly progress indicator — derived from the same expected/entered figures above. */}
      <div className="mb-5 rounded-lg border border-slate-200 bg-white px-4 py-3 shadow-card">
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm">
          <span className="font-medium text-slate-700">Weekly progress</span>
          <span className="text-slate-500">
            {formatHours(total)} of {formatHours(expected)} expected · <span className="font-semibold text-slate-700">{expected > 0 ? percent(total, expected) : 0}%</span>
          </span>
        </div>
        {categories ? (
          <>
            <div className="flex h-2 overflow-hidden rounded-full bg-slate-100" aria-hidden="true">
              {activityKinds.map((kind) => <div key={kind} className={activityStyles[kind].fill} style={{ width: `${categories[kind] / Math.max(total, expected, 1) * 100}%` }} />)}
            </div>
            <CategoryLegend hours={categories} className="mt-2.5" />
          </>
        ) : <ProgressBar value={total} max={Math.max(expected, 1)} tone={total >= expected && expected > 0 ? 'green' : total > expected ? 'amber' : 'blue'} />}
      </div>

      <Card>
        <CardHeader
          title={`Week of ${formatWeekRange(weekStart)}`}
          description={`${calendar?.name ?? 'Calendar'} · ${settings.defaultHoursPerDay}h working day · Submission deadline ${settings.submissionDeadline}`}
          actions={
            <div className="flex flex-wrap items-center gap-3">
              <div className="w-48">
                <Toggle checked={showWeekend} onChange={setShowWeekend} label="Show weekend" disabled={hasWeekendHours} />
              </div>
              <Button variant="secondary" size="sm" icon={Copy} onClick={copyPrevious} disabled={!previous || allLocked}>
                Copy previous week
              </Button>
            </div>
          }
        />
        {entries.length > 0 || activityAccess ? (
          <TimesheetGrid
            entries={entries}
            onChange={setEntries}
            activitiesReadOnly={activityReadOnly}
            activities={categories ? {
              hours: categories,
              entries: manual,
              onAdd: (kind) => setEditor({ kind, source: 'company_lms', name: '', description: '' }),
              onEdit: (entry) => setEditor({ kind: entry.activityKind, entryId: entry.entryId, source: entry.trainingSource ?? 'company_lms', name: entry.name, description: entry.description }),
              onChange: updateManual,
              onRemove: (id) => changeManual((current) => current.filter((entry) => entry.entryId !== id)),
            } : undefined}
            days={days}
            showWeekend={showWeekend}
            allowWeekendEntry={settings.allowWeekendEntry}
            dailyThreshold={policy.dailyThreshold}
            increment={settings.hourIncrement}
            halfDayHours={halfDay}
            invalidDescriptions={invalid}
            overtimeByDay={overtime.byDay}
          />
        ) : (
          <CardBody>
            <p className="text-sm text-slate-500">There are no projects to record time against for this week.</p>
          </CardBody>
        )}

        {overtime.total > 0 && (
          <div className="border-t border-slate-200 px-5 py-3">
            <Alert tone="warning" title={`${formatHours(overtime.total)} additional hours will be flagged for overtime processing`}>
              <p>
                Hours above {policy.dailyThreshold}h per day{policy.weekendApplicable ? ', weekend' : ''}
                {policy.holidayApplicable ? ' and holiday' : ''} hours are sent to the project manager for overtime approval when you submit.
              </p>
              {ambiguousOtDays.length > 0 && (
                <div className="mt-2.5 space-y-2 border-t border-amber-200 pt-2.5">
                  <p className="text-xs font-medium text-amber-800">
                    These days have overtime across more than one project — choose which project&rsquo;s manager should review each:
                  </p>
                  {ambiguousOtDays.map(({ i, hours, candidates }) => (
                    <div key={i} className="flex flex-wrap items-center gap-2">
                      <span className="w-32 shrink-0 text-xs text-amber-900">
                        {DAY_SHORT[i]} {formatShort(days[i].date)} · +{formatHours(hours)}
                      </span>
                      <Select
                        value={overtime.byDayProject[i] ?? candidates[0]!.projectId}
                        onChange={(e) => setOtProjectChoice((m) => ({ ...m, [i]: e.target.value }))}
                        className="h-8 w-auto text-xs"
                      >
                        {candidates.map((c) => (
                          <option key={c.projectId} value={c.projectId}>
                            {projectName(c.projectId)}
                          </option>
                        ))}
                      </Select>
                    </div>
                  ))}
                </div>
              )}
            </Alert>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/60 px-5 py-3">
          <p className="text-xs text-slate-500">
            {invalid.size > 0 ? (
              <span className="font-medium text-rose-600">
                {invalid.size} project{invalid.size === 1 ? '' : 's'} need{invalid.size === 1 ? 's' : ''} a work description.
              </span>
            ) : dirty ? (
              <span className="font-medium text-amber-700">You have unsaved changes.</span>
            ) : savedSheet ? (
              `Last updated ${formatDateTime(savedSheet.updatedAt)}`
            ) : (
              'Not saved yet.'
            )}
            {isFuture && !activityAccess && ' · Future weeks can be saved as draft only.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" icon={RotateCcw} onClick={() => { setEntries(baseline); changeManual(() => currentActivityWeek?.baseline ?? []); }} disabled={!dirty || !!busy}>
              Discard changes
            </Button>
            <Button variant="secondary" icon={Save} onClick={() => persist(false)} loading={busy === 'save'} disabled={(activityAccess && !currentActivityWeek) || !!busy || (currentActivityWeek ? weekReadOnly || ((approvedActivityLock || !dirty) && (allLocked || combined.length === 0)) : allLocked || entries.length === 0)}>
              Save Draft
            </Button>
            <Button icon={Send} onClick={() => validate() && setConfirm(true)} disabled={(activityAccess && !currentActivityWeek) || allLocked || isFuture || !!busy || (currentActivityWeek && weekReadOnly) || combined.length === 0}>
              {status === 'returned' || status === 'rejected' ? 'Resubmit' : 'Submit Timesheet'}
            </Button>
          </div>
        </div>
      </Card>

      {(entries.length > 0 || categories) && <WeeklyProgressSummary entries={entries} categories={categories} />}

      {savedSheet && savedSheet.history.length > 0 && (
        <Card className="mt-5">
          <CardHeader title="Approval history & comments" description="Every submission, review and change made to this week's timesheet." />
          <CardBody>
            <ApprovalHistory events={savedSheet.history} />
          </CardBody>
        </Card>
      )}

      {editor && (
        <Modal open title={`${editor.entryId ? 'Edit' : 'Add'} ${editor.kind}`} size="sm" onClose={() => setEditor(undefined)}>
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); saveActivity(); }}>
            {editor.kind === 'training' && (
              <label className="block text-sm font-medium">
                Training source
                <select className="mt-1 w-full rounded-md border border-slate-300 p-2" value={editor.source} onChange={(event) => setEditor({ ...editor, source: event.target.value as TrainingSource })}>
                  <option value="company_lms">Company LMS</option>
                  <option value="other_required">Other Required Training</option>
                </select>
              </label>
            )}
            <label className="block text-sm font-medium">
              {editor.kind === 'training' ? 'Training name' : 'Event name'}
              <input className="mt-1 w-full rounded-md border border-slate-300 p-2" required maxLength={200} value={editor.name} onChange={(event) => setEditor({ ...editor, name: event.target.value })} />
            </label>
            <label className="block text-sm font-medium">
              Description
              <textarea className="mt-1 w-full rounded-md border border-slate-300 p-2" required maxLength={2000} value={editor.description} onChange={(event) => setEditor({ ...editor, description: event.target.value })} />
            </label>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setEditor(undefined)}>Cancel</Button>
              <Button type="submit" disabled={activityReadOnly || !editor.name.trim() || !editor.description.trim()}>{editor.entryId ? 'Save changes' : `Add ${editor.kind}`}</Button>
            </div>
          </form>
        </Modal>
      )}
      <ConfirmDialog
        open={confirm}
        title="Submit timesheet?"
        confirmLabel="Submit"
        busy={busy === 'submit'}
        onCancel={() => setConfirm(false)}
        onConfirm={() => persist(true)}
        message={
          <div className="space-y-3">
            <p>
              You are submitting <span className="font-semibold text-slate-800">{formatHours(total)}</span> for the week of {formatWeekRange(weekStart)} across{' '}
              {currentActivityWeek ? `${combined.filter((entry) => sum(entry.hours) > 0).length} work activities.`
                : `${editable.filter((e) => sum(e.hours) > 0).length} project(s). Each project's hours go to its project manager for approval.`}
            </p>
            {overtime.total > 0 && <Alert tone="warning">{formatHours(overtime.total)} will be flagged as additional (overtime) hours.</Alert>}
            <p className="text-xs text-slate-500">Submitted entries are locked until they are approved, returned or reopened.</p>
          </div>
        }
      />
    </div>
  );
}
