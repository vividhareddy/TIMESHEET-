import { describe, expect, it } from 'vitest';
import {
  allocation,
  calendar,
  department,
  employee,
  holiday,
  leaveRequest,
  organisation,
  overtimeRequest,
  project,
  revokedToken,
  timesheet,
  timesheetEvent,
  workLocation,
} from '../src/scripts/pgTransforms.js';

describe('organisation', () => {
  it('preserves settings and applies empty object defaults', () => {
    expect(organisation({
      id: 'org-1',
      name: 'Acme',
      created_at: new Date('2026-12-01T00:00:00Z'),
    })).toEqual({
      _id: 'org-1',
      name: 'Acme',
      settings: {},
      overtimePolicy: {},
      createdAt: new Date('2026-12-01T00:00:00Z'),
      __v: 0,
    });

    expect(organisation({ id: 'org-2', settings: { weekStart: 1 }, overtime_policy: { enabled: true } }))
      .toMatchObject({ _id: 'org-2', settings: { weekStart: 1 }, overtimePolicy: { enabled: true } });
  });
});

describe('department and workLocation', () => {
  it('maps department IDs without changing their values', () => {
    expect(department({ id: 'dept-1', organisation_id: 'org-1', name: 'Engineering' })).toEqual({
      _id: 'dept-1', organisationId: 'org-1', name: 'Engineering', __v: 0,
    });
  });

  it('trims country text and normalizes a missing default calendar', () => {
    expect(workLocation({
      id: 'location-1',
      organisation_id: 'org-1',
      name: 'Office',
      country: ' IN ',
      default_calendar_id: null,
    })).toEqual({
      _id: 'location-1',
      organisationId: 'org-1',
      name: 'Office',
      country: 'IN',
      defaultCalendarId: null,
      __v: 0,
    });
    expect(workLocation({ id: 'location-2', country: undefined }).country).toBe('');
  });
});

describe('calendar and holiday', () => {
  it('converts PostgreSQL numeric calendar values to numbers', () => {
    expect(calendar({
      id: 'calendar-1',
      organisation_id: 'org-1',
      name: 'US weekdays',
      country: ' US ',
      timezone: 'America/New_York',
      working_days: ['1', '2', '3', '4', '5'],
      hours_per_day: '7.5',
      created_at: new Date('2026-12-01T00:00:00Z'),
    })).toMatchObject({
      _id: 'calendar-1',
      country: 'US',
      workingDays: [1, 2, 3, 4, 5],
      hoursPerDay: 7.5,
    });
  });

  it('keeps the calendar date and holiday fields intact', () => {
    expect(holiday({
      id: 'holiday-1',
      calendar_id: 'calendar-1',
      date: '2026-12-25',
      name: 'Winter holiday',
      type: 'public',
    })).toEqual({
      _id: 'holiday-1',
      calendarId: 'calendar-1',
      date: '2026-12-25',
      name: 'Winter holiday',
      type: 'public',
      __v: 0,
    });
  });
});

describe('employee', () => {
  it('normalizes email, nullable references, country, and numeric capacity', () => {
    expect(employee({
      id: 'employee-1',
      organisation_id: 'org-1',
      employee_code: 'E-1',
      name: 'Alex',
      email: 'Alex.Example@Example.COM',
      password_hash: '$2b$12$hash',
      phone: null,
      department: null,
      designation: null,
      work_location: null,
      country: ' IN ',
      calendar_id: null,
      manager_id: null,
      system_role: 'associate',
      status: 'active',
      weekly_capacity: '37.5',
      join_date: '2026-01-05',
      last_login_at: null,
      created_at: new Date('2026-01-05T00:00:00Z'),
      updated_at: new Date('2026-12-01T00:00:00Z'),
    })).toMatchObject({
      _id: 'employee-1',
      email: 'alex.example@example.com',
      passwordHash: '$2b$12$hash',
      phone: '',
      department: '',
      designation: '',
      workLocation: '',
      country: 'IN',
      calendarId: null,
      managerId: null,
      weeklyCapacity: 37.5,
      lastLoginAt: null,
      __v: 0,
    });
  });

  it('defaults a blank country to US', () => {
    expect(employee({ id: 'employee-2', email: 'alex@example.com', country: '  ' }).country).toBe('US');
  });
});

describe('project and allocation', () => {
  it('uppercases project codes and defaults optional description and color text', () => {
    expect(project({
      id: 'project-1',
      organisation_id: 'org-1',
      code: 'apollo',
      name: 'Apollo',
      client: 'Acme',
      description: null,
      manager_id: 'employee-1',
      start_date: '2026-01-01',
      end_date: '2026-12-31',
      status: 'active',
      billable: true,
      color: ' #aabbcc ',
    })).toMatchObject({
      _id: 'project-1',
      code: 'APOLLO',
      description: '',
      color: '#aabbcc',
    });
  });

  it('converts allocation hours and normalizes an absent creator', () => {
    expect(allocation({
      id: 'allocation-1',
      organisation_id: 'org-1',
      employee_id: 'employee-1',
      project_id: 'project-1',
      project_role: 'Developer',
      weekly_hours: '20.5',
      start_date: '2026-01-01',
      end_date: '2026-12-31',
      created_by: undefined,
    })).toMatchObject({
      _id: 'allocation-1',
      weeklyHours: 20.5,
      createdBy: null,
    });
  });
});

describe('timesheet', () => {
  it('orders embedded entries by position then project ID and converts hour arrays', () => {
    const doc = timesheet({
      id: 'timesheet-1',
      organisation_id: 'org-1',
      employee_id: 'employee-1',
      week_start: '2026-11-30',
      submitted_at: null,
    }, [
      {
        project_id: 'project-z',
        position: 1,
        hours: ['1', '0', '0', '0', '0', '0', '0'],
        original_hours: ['2', '0', '0', '0', '0', '0', '0'],
        status: 'approved',
        manager_comment: 'Updated',
        reviewed_by: 'manager-1',
        reviewed_at: new Date('2026-12-01T00:00:00Z'),
        updated_at: new Date('2026-12-01T00:00:00Z'),
      },
      {
        project_id: 'project-c',
        position: 2,
        hours: ['3', '0', '0', '0', '0', '0', '0'],
        original_hours: null,
        status: 'draft',
      },
      {
        project_id: 'project-a',
        position: 1,
        hours: ['4', '0', '0', '0', '0', '0', '0'],
        status: 'draft',
      },
    ]);

    expect(doc).toMatchObject({ _id: 'timesheet-1', submittedAt: null });
    expect(doc.entries).toMatchObject([
      { projectId: 'project-a', hours: [4, 0, 0, 0, 0, 0, 0], managerComment: null, reviewedBy: null },
      { projectId: 'project-z', hours: [1, 0, 0, 0, 0, 0, 0], originalHours: [2, 0, 0, 0, 0, 0, 0] },
      { projectId: 'project-c', hours: [3, 0, 0, 0, 0, 0, 0], description: '', reviewedAt: null },
    ]);
    expect((doc.entries as Array<Record<string, unknown>>)[2]).not.toHaveProperty('originalHours');
  });
});

describe('timesheetEvent, leaveRequest, overtimeRequest, and revokedToken', () => {
  it('normalizes nullable event fields', () => {
    expect(timesheetEvent({
      id: 'event-1',
      timesheet_id: 'timesheet-1',
      at: new Date('2026-12-01T00:00:00Z'),
      actor_id: 'employee-1',
      action: 'submitted',
      project_id: null,
      comment: null,
    })).toMatchObject({ _id: 'event-1', projectId: null, comment: null });
  });

  it('converts leave request hours and normalizes absent reviewer fields', () => {
    expect(leaveRequest({
      id: 'leave-1',
      organisation_id: 'org-1',
      employee_id: 'employee-1',
      date: '2026-12-25',
      duration: 'full',
      hours: '8',
      reason: 'Holiday',
      status: 'approved',
      applied_on: new Date('2026-12-01T00:00:00Z'),
      reviewer_id: null,
      reviewer_comment: null,
      reviewed_at: null,
    })).toMatchObject({
      _id: 'leave-1',
      date: '2026-12-25',
      hours: 8,
      reviewerId: null,
      reviewerComment: null,
      reviewedAt: null,
    });
  });

  it('converts overtime fields and maps null dates and references', () => {
    expect(overtimeRequest({
      id: 'overtime-1',
      organisation_id: 'org-1',
      employee_id: 'employee-1',
      project_id: 'project-1',
      week_start: '2026-11-30',
      date: null,
      hours: '2.5',
      reason: 'Release support',
      source: 'pre_approval',
      status: 'pending',
      timesheet_id: null,
      reviewer_id: null,
      reviewer_comment: null,
      reviewed_at: null,
    })).toMatchObject({
      _id: 'overtime-1',
      hours: 2.5,
      date: null,
      timesheetId: null,
      reviewerId: null,
    });
  });

  it('preserves the revoked token ID and expiration timestamp', () => {
    const expiresAt = new Date('2026-12-31T00:00:00Z');
    expect(revokedToken({ jti: 'token-1', expires_at: expiresAt }))
      .toEqual({ _id: 'token-1', expiresAt, __v: 0 });
  });
});
