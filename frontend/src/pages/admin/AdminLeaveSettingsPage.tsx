import { useEffect, useState } from 'react';
import { Plus, Pencil } from 'lucide-react';
import type { LeaveType } from '@/types';
import type { LeaveTypeInput } from '@/types/api';
import { useAppData } from '@/context/AppDataContext';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { PageHeader, EmptyState } from '@/components/common/Misc';
import { Card } from '@/components/common/Card';
import { Button } from '@/components/common/Button';
import { Badge } from '@/components/common/Badge';
import { Modal } from '@/components/common/Modal';
import { Field, Input, Textarea, Toggle } from '@/components/forms/FormControls';
import { ApiError } from '@/services';

const emptyType = (): LeaveTypeInput => ({
  name: '', code: '', description: '', annualEntitlement: 0, allowHalfDay: true, requireDocument: false,
  allowNegativeBalance: false, allowCarryForward: false, maxCarryForward: 0, isActive: true,
});

export function AdminLeaveSettingsPage() {
  const { leaveTypes } = useAppData();
  const [editingType, setEditingType] = useState<LeaveType | null | undefined>(undefined);

  return (
    <div>
      <PageHeader
        title="Leave Settings"
        description="Configure the leave types your organisation offers."
        actions={<Button icon={Plus} onClick={() => setEditingType(null)}>New leave type</Button>}
      />

      <Card>
        <ul className="divide-y divide-slate-100">
          {leaveTypes.map((t) => (
            <li key={t.id} className={t.isActive ? undefined : 'opacity-60'}>
              <div className="flex items-center justify-between gap-3 px-5 py-3.5">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-medium text-slate-800">
                    {t.name} <Badge>{t.code}</Badge>
                    {!t.isActive && <Badge tone="slate">Inactive</Badge>}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {t.annualEntitlement}d/year · {t.allowHalfDay ? 'Half-day allowed' : 'Full day only'} · {t.requireDocument ? 'Document required' : 'No document required'}
                    {t.allowCarryForward && ` · Carries forward up to ${t.maxCarryForward}d`}
                    {t.allowNegativeBalance && ' · Negative balance allowed'}
                  </p>
                  {t.description && <p className="mt-0.5 text-xs text-slate-500">{t.description}</p>}
                </div>
                <Button size="sm" variant="secondary" icon={Pencil} onClick={() => setEditingType(t)}>Edit</Button>
              </div>
            </li>
          ))}
          {!leaveTypes.length && <EmptyState title="No leave types yet" description="Create one (e.g. Casual Leave, Sick Leave) to let employees apply." />}
        </ul>
      </Card>

      <LeaveTypeModal open={editingType !== undefined} leaveType={editingType ?? null} onClose={() => setEditingType(undefined)} />
    </div>
  );
}

function LeaveTypeModal({ open, leaveType, onClose }: { open: boolean; leaveType: LeaveType | null; onClose: () => void }) {
  const { createLeaveType, updateLeaveType } = useAppData();
  const { busy, run } = useAsyncAction();
  const [form, setForm] = useState<LeaveTypeInput>(emptyType());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setForm(leaveType ? { ...leaveType } : emptyType());
      setErrors({});
      setError(null);
    }
  }, [open, leaveType]);

  const submit = async () => {
    setError(null);
    setErrors({});
    const ok = await run(
      () =>
        (leaveType ? updateLeaveType(leaveType.id, form) : createLeaveType(form)).catch((err: unknown) => {
          if (err instanceof ApiError && err.fieldErrors) setErrors(err.fieldErrors);
          setError(err instanceof Error ? err.message : 'Could not save the leave type.');
          throw err;
        }),
      { title: leaveType ? 'Leave type updated' : 'Leave type created', message: form.name },
    );
    if (ok) onClose();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title={leaveType ? 'Edit leave type' : 'New leave type'}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button loading={busy} onClick={submit}>{leaveType ? 'Save' : 'Create'}</Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <p className="text-sm text-rose-600">{error}</p>}
        <div className="grid grid-cols-[1fr_100px] gap-3">
          <Field label="Name" required error={errors.name}>
            <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="e.g. Casual Leave" invalid={!!errors.name} />
          </Field>
          <Field label="Code" required error={errors.code}>
            <Input value={form.code} onChange={(e) => setForm((f) => ({ ...f, code: e.target.value.toUpperCase() }))} placeholder="CL" invalid={!!errors.code} />
          </Field>
        </div>
        <Field label="Description">
          <Textarea rows={2} value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} />
        </Field>
        <Field label="Annual entitlement (days)" required error={errors.annualEntitlement}>
          <Input type="number" min={0} max={365} value={form.annualEntitlement} onChange={(e) => setForm((f) => ({ ...f, annualEntitlement: Number(e.target.value) }))} />
        </Field>
        <Toggle checked={form.allowHalfDay} onChange={(v) => setForm((f) => ({ ...f, allowHalfDay: v }))} label="Allow half-day leave" />
        <Toggle checked={form.requireDocument} onChange={(v) => setForm((f) => ({ ...f, requireDocument: v }))} label="Require a supporting document" />
        <Toggle checked={form.allowNegativeBalance} onChange={(v) => setForm((f) => ({ ...f, allowNegativeBalance: v }))} label="Allow negative balance" description="Employees can go below zero (e.g. Loss of Pay)." />
        <Toggle checked={form.allowCarryForward} onChange={(v) => setForm((f) => ({ ...f, allowCarryForward: v }))} label="Allow carry-forward to next year" />
        {form.allowCarryForward && (
          <Field label="Max carry-forward (days)" error={errors.maxCarryForward}>
            <Input type="number" min={0} max={365} value={form.maxCarryForward} onChange={(e) => setForm((f) => ({ ...f, maxCarryForward: Number(e.target.value) }))} />
          </Field>
        )}
        <Toggle checked={form.isActive} onChange={(v) => setForm((f) => ({ ...f, isActive: v }))} label="Active" description="Inactive types are hidden from Apply Leave." />
      </div>
    </Modal>
  );
}
