import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EmployeeModel, employeeFromDoc, type EmployeeLean } from '../src/models/employee.js';

function leanEmployee(overrides: Partial<EmployeeLean> = {}): EmployeeLean {
  return {
    _id: randomUUID(),
    organisationId: randomUUID(),
    employeeCode: 'EMP0001',
    name: 'Jordan Rivers',
    email: 'jordan@example.com',
    passwordHash: 'a-bcrypt-hash',
    systemRole: 'associate',
    status: 'active',
    weeklyCapacity: 40,
    joinDate: '2026-01-01',
    ...overrides,
  };
}

describe('employeeFromDoc', () => {
  it('maps a lean document to the frontend Employee shape', () => {
    const emp = employeeFromDoc(leanEmployee({ phone: '555-1234', department: 'Engineering' }));
    expect(emp).toMatchObject({ employeeCode: 'EMP0001', name: 'Jordan Rivers', phone: '555-1234', department: 'Engineering' });
  });

  it('defaults missing optional fields', () => {
    const emp = employeeFromDoc(leanEmployee());
    expect(emp.phone).toBe('');
    expect(emp.department).toBe('');
    expect(emp.designation).toBe('');
    expect(emp.workLocation).toBe('');
    expect(emp.country).toBe('US');
    expect(emp.calendarId).toBe('');
    expect(emp.managerId).toBeNull();
  });

  it('keeps the password hash and session version private', () => {
    const emp = employeeFromDoc(leanEmployee({ passwordHash: 'super-secret-hash', sessionVersion: 3 }));
    expect(emp).not.toHaveProperty('passwordHash');
    expect(emp).not.toHaveProperty('sessionVersion');
  });
});

describe('EmployeeModel schema validation', () => {
  function doc(overrides: Record<string, unknown> = {}) {
    return new EmployeeModel({
      organisationId: randomUUID(),
      employeeCode: 'EMP0002',
      name: 'Alex Kim',
      email: 'alex@example.com',
      passwordHash: 'x'.repeat(60),
      systemRole: 'manager',
      weeklyCapacity: 40,
      ...overrides,
    });
  }

  it('accepts a well-formed employee', async () => {
    await expect(doc().validate()).resolves.toBeUndefined();
  });

  it('rejects a missing required field', async () => {
    await expect(doc({ name: undefined }).validate()).rejects.toThrow();
  });

  it('rejects an invalid systemRole', async () => {
    await expect(doc({ systemRole: 'superuser' }).validate()).rejects.toThrow();
  });

  it('rejects an invalid status', async () => {
    await expect(doc({ status: 'archived' }).validate()).rejects.toThrow();
  });

  it('rejects a negative weekly capacity', async () => {
    await expect(doc({ weeklyCapacity: -5 }).validate()).rejects.toThrow();
  });

  it('defaults status to active', () => {
    expect(doc().status).toBe('active');
  });

  it('defaults the session version to zero', () => {
    expect(doc().sessionVersion).toBe(0);
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid session version %s', async (sessionVersion) => {
    await expect(doc({ sessionVersion }).validate()).rejects.toThrow('sessionVersion');
  });

  it('lower-cases the email', () => {
    expect(doc({ email: 'ALEX@EXAMPLE.COM' }).email).toBe('alex@example.com');
  });

  it('upper-cases the employee code', () => {
    expect(doc({ employeeCode: 'emp0099' }).employeeCode).toBe('EMP0099');
  });
});
