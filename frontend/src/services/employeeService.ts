import type { Employee, EmployeeStatus } from '@/types';
import type { EmployeeInput, StatusChangeRequest } from '@/types/api';
import { apiClient, unwrap } from './api';

type EmployeeReadResponse = Omit<Employee, 'phone' | 'joinDate'> & Partial<Pick<Employee, 'phone' | 'joinDate'>>;

/** Map optional API fields to the existing UI model without inventing profile data. */
function toEmployee(employee: EmployeeReadResponse): Employee {
  return { ...employee, phone: employee.phone ?? '', joinDate: employee.joinDate ?? '' };
}

export const employeeService = {
  /** GET /employees */
  list: async () => (await unwrap(apiClient.get<EmployeeReadResponse[]>('/employees'))).map(toEmployee),
  /** GET /employees/:id */
  get: async (id: string) => toEmployee(await unwrap(apiClient.get<EmployeeReadResponse>(`/employees/${id}`))),
  /** POST /employees — server validates unique employee ID and email (409 with fieldErrors). */
  create: (body: EmployeeInput) => unwrap(apiClient.post<Employee>('/employees', body)),
  /** PUT /employees/:id */
  update: (id: string, body: EmployeeInput) => unwrap(apiClient.put<Employee>(`/employees/${id}`, body)),
  /** PATCH /employees/:id/status */
  setStatus: (id: string, status: EmployeeStatus) =>
    unwrap(apiClient.patch<Employee>(`/employees/${id}/status`, { status } satisfies StatusChangeRequest<EmployeeStatus>)),
};
