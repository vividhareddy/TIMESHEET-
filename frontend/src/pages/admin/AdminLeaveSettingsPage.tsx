import { useEffect, useState } from 'react';
import { Plus, Pencil } from 'lucide-react';
import type { CountryCode, LeaveCreditFrequency, LeavePolicy, LeaveType } from '@/types';
import type { LeavePolicyInput, LeaveTypeInput } from '@/types/api';
import { useAppData } from '@/context/AppDataContext';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { useReferenceData } from '@/hooks/useLookups';
import { formatDate, todayISO } from '@/utils/date';
import { PageHeader, Tabs, EmptyState } from '@/components/common/Misc';
import { Card } from '@/components/common/Card';
import { Button } from '@/components/common/Button';
import { Badge } from '@/components/common/Badge';
import { Modal } from '@/components/common/Modal';
import { Field, Input, Select, Textarea, Toggle } from '@/components/forms/FormControls';
import { ApiError } from '@/services';

type Tab = 'types' | 'policies';

const emptyType = (): LeaveTypeInput => ({
  name: '', code: '', description: '', annualEntitlement: 0, allowHalfDay: true, requireDocument: false,
  allowNegativeBalance: false, allowCarryForward: false, maxCarryForward: 0, isActive: true,
});

const emptyPolicy = (leaveTypeId: string): LeavePolicyInput => ({
  leaveTypeId, country: 'US', entitlement: 0, creditFrequency: 'annual', maxBalance: null,
  allowCarryForward: false, maxCarryForward: 0, effectiveDate: todayISO(), isActive: true,
});

export function AdminLeaveSettingsPage() {
  const { leaveTypes, leavePolicies } = useAppData();
  const ref = useReferenceData();
  const [tab, setTab] = useState<Tab>('types');
  const [editingType, setEditingType] = useState<LeaveType | null | undefined>(undefined);
  const [editingPolicy, setEditingPolicy] = useState<LeavePolicy | null | undefined>(undefined);

  return (
    <div>
      <PageHeader
        title="Leave Settings"
        description="Configure the leave types your organisation offers and any country-specific policies."
        actions={
          tab === 'types'
            ? <Button icon={Plus} onClick={() => setEditingType(null)}>New leave type</Button>
            : <Button icon={Plus} onClick={() => setEditingPolicy(null)} disabled={!leaveTypes.length}>New policy</Button>
        }
      />
      <Tabs value={tab} onChange={(v) => setTab(v as Tab)} options={[{ value: 'types', label: 'Leave types', count: leaveTypes.length }, { value: 'policies', label: 'Country policies', count: leavePolicies.length }]} />

      {tab === 'types' && (
        <Card>
          <ul className="divide-y divide-slate-100">
            {leaveTypes.map((t) => (
              <li key={t.id} className={cnOpacity(!t.isActive)}>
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
      )}

      {tab === 'policies' && (
        <Card>
          <ul className="divide-y divide-slate-100">
            {leavePolicies.map((p) => {
              const type = leaveTypes.find((t) => t.id === p.leaveTypeId);
              return (
                <li key={p.id} className={cnOpacity(!p.isActive)}>
                  <div className="flex items-center justify-between gap-3 px-5 py-3.5">
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 text-sm font-medium text-slate-800">
                        {type?.name ?? 'Unknown type'} <Badge>{ref.label(ref.countries, p.country)}</Badge>
                        {!p.isActive && <Badge tone="slate">Inactive</Badge>}
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {p.entitlement}d/year · credited {p.creditFrequency} · effective {formatDate(p.effectiveDate)}
                        {p.allowCarryForward && ` · carries forward up to ${p.maxCarryForward}d`}
                        {p.maxBalance != null && ` · max balance ${p.maxBalance}d`}
                      </p>
                    </div>
                    <Button size="sm" variant="secondary" icon={Pencil} onClick={() => setEditingPolicy(p)}>Edit</Button>
                  </div>
                </li>
              );
            })}
            {!leavePolicies.length && <EmptyState title="No country policies yet" description="Leave types use their own default entitlement until a policy overrides it for a country." />}
          </ul>
        </Card>
      )}

      <LeaveTypeModal open={editingType !== undefined} leaveType={editingType ?? null} onClose={() => setEditingType(undefined)} />
      <LeavePolicyModal open={editingPolicy !== undefined} policy={editingPolicy ?? null} leaveTypes={leaveTypes} onClose={() => setEditingPolicy(undefined)} />
    </div>
  );
}

const cnOpacity = (dim: boolean) => (dim ? 'opacity-60' : undefined);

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

function LeavePolicyModal({ open, policy, leaveTypes, onClose }: { open: boolean; policy: LeavePolicy | null; leaveTypes: LeaveType[]; onClose: () => void }) {
  const { createLeavePolicy, updateLeavePolicy } = useAppData();
  const ref = useReferenceData();
  const { busy, run } = useAsyncAction();
  const [form, setForm] = useState<LeavePolicyInput>(emptyPolicy(leaveTypes[0]?.id ?? ''));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setForm(policy ? { ...policy } : emptyPolicy(leaveTypes[0]?.id ?? ''));
      setErrors({});
      setError(null);
    }
  }, [open, policy, leaveTypes]);

  const submit = async () => {
    setError(null);
    setErrors({});
    const ok = await run(
      () =>
        (policy ? updateLeavePolicy(policy.id, form) : createLeavePolicy(form)).catch((err: unknown) => {
          if (err instanceof ApiError && err.fieldErrors) setErrors(err.fieldErrors);
          setError(err instanceof Error ? err.message : 'Could not save the policy.');
          throw err;
        }),
      { title: policy ? 'Policy updated' : 'Policy created' },
    );
    if (ok) onClose();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title={policy ? 'Edit leave policy' : 'New leave policy'}
      description="Overrides a leave type's default entitlement for one country, from an effective date."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button loading={busy} onClick={submit}>{policy ? 'Save' : 'Create'}</Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <p className="text-sm text-rose-600">{error}</p>}
        <Field label="Leave type" required error={errors.leaveTypeId}>
          <Select value={form.leaveTypeId} onChange={(e) => setForm((f) => ({ ...f, leaveTypeId: e.target.value }))}>
            {leaveTypes.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.code})</option>)}
          </Select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Country" required error={errors.country}>
            <Select value={form.country} onChange={(e) => setForm((f) => ({ ...f, country: e.target.value as CountryCode }))}>
              {ref.countries.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </Select>
          </Field>
          <Field label="Entitlement (days)" required error={errors.entitlement}>
            <Input type="number" min={0} max={365} value={form.entitlement} onChange={(e) => setForm((f) => ({ ...f, entitlement: Number(e.target.value) }))} />
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Credited">
            <Select value={form.creditFrequency} onChange={(e) => setForm((f) => ({ ...f, creditFrequency: e.target.value as LeaveCreditFrequency }))}>
              <option value="annual">Annually</option>
              <option value="monthly">Monthly</option>
            </Select>
          </Field>
          <Field label="Effective from" required error={errors.effectiveDate}>
            <Input type="date" value={form.effectiveDate} onChange={(e) => setForm((f) => ({ ...f, effectiveDate: e.target.value }))} />
          </Field>
        </div>
        <Field label="Maximum balance (days, optional)" error={errors.maxBalance}>
          <Input type="number" min={0} max={365} value={form.maxBalance ?? ''} onChange={(e) => setForm((f) => ({ ...f, maxBalance: e.target.value === '' ? null : Number(e.target.value) }))} />
        </Field>
        <Toggle checked={form.allowCarryForward} onChange={(v) => setForm((f) => ({ ...f, allowCarryForward: v }))} label="Allow carry-forward to next year" />
        {form.allowCarryForward && (
          <Field label="Max carry-forward (days)" error={errors.maxCarryForward}>
            <Input type="number" min={0} max={365} value={form.maxCarryForward} onChange={(e) => setForm((f) => ({ ...f, maxCarryForward: Number(e.target.value) }))} />
          </Field>
        )}
        <Toggle checked={form.isActive} onChange={(v) => setForm((f) => ({ ...f, isActive: v }))} label="Active" />
      </div>
    </Modal>
  );
}
