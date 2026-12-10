import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AllocationModel, Project } from '../src/models/project.js';

function projectDoc(overrides: Record<string, unknown> = {}) {
  return new Project({
    organisationId: randomUUID(),
    code: 'PRJ-1',
    name: 'Atlas Migration',
    client: 'Acme Corp',
    managerId: randomUUID(),
    startDate: '2026-01-01',
    endDate: '2026-06-30',
    color: '#1a2b3c',
    ...overrides,
  });
}

function allocationDoc(overrides: Record<string, unknown> = {}) {
  return new AllocationModel({
    organisationId: randomUUID(),
    employeeId: randomUUID(),
    projectId: randomUUID(),
    weeklyHours: 20,
    startDate: '2026-01-01',
    endDate: '2026-12-31',
    ...overrides,
  });
}

describe('Project schema validation', () => {
  it('accepts a well-formed project', async () => {
    await expect(projectDoc().validate()).resolves.toBeUndefined();
  });

  it('rejects an end date before the start date', async () => {
    await expect(projectDoc({ startDate: '2026-06-01', endDate: '2026-01-01' }).validate()).rejects.toThrow();
  });

  it('accepts an end date equal to the start date', async () => {
    await expect(projectDoc({ startDate: '2026-06-01', endDate: '2026-06-01' }).validate()).resolves.toBeUndefined();
  });

  it('rejects a malformed color', async () => {
    await expect(projectDoc({ color: 'blue' }).validate()).rejects.toThrow();
  });

  it('rejects an invalid status', async () => {
    await expect(projectDoc({ status: 'archived' }).validate()).rejects.toThrow();
  });

  it('defaults billable to true and overtimeAccepted to false', () => {
    const p = projectDoc();
    expect(p.billable).toBe(true);
    expect(p.overtimeAccepted).toBe(false);
  });

  it('upper-cases the project code', () => {
    expect(projectDoc({ code: 'prj-2' }).code).toBe('PRJ-2');
  });
});

describe('Allocation schema validation', () => {
  it('accepts a well-formed allocation', async () => {
    await expect(allocationDoc().validate()).resolves.toBeUndefined();
  });

  it('rejects zero weekly hours', async () => {
    await expect(allocationDoc({ weeklyHours: 0 }).validate()).rejects.toThrow();
  });

  it('rejects weekly hours above 60', async () => {
    await expect(allocationDoc({ weeklyHours: 61 }).validate()).rejects.toThrow();
  });

  it('rejects an end date before the start date', async () => {
    await expect(allocationDoc({ startDate: '2026-06-01', endDate: '2026-01-01' }).validate()).rejects.toThrow();
  });

  it('defaults the project role', () => {
    expect(allocationDoc().projectRole).toBe('Team member');
  });
});
