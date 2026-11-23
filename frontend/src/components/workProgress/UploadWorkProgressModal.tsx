import { useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, Upload } from 'lucide-react';
import type { WorkProgressRow, WorkProgressUploadPreview } from '@/types/api';
import { useToast } from '@/context/ToastContext';
import { workProgressService } from '@/services';
import { cn } from '@/utils/format';
import { Modal } from '@/components/common/Modal';
import { Button } from '@/components/common/Button';
import { Field } from '@/components/forms/FormControls';
import { Alert } from '@/components/common/Misc';
import { DataTable, type Column } from '@/components/tables/DataTable';
import { Spinner } from '@/components/common/StatusScreen';

interface UploadWorkProgressModalProps {
  open: boolean;
  onClose: () => void;
  /** Called after a successful import; the caller closes the modal and refreshes its data. */
  onImported: () => void;
}

const COLUMNS: Column<WorkProgressRow>[] = [
  { key: 'row', header: '#', render: (r) => r.rowNumber },
  { key: 'employee', header: 'Employee', render: (r) => `${r.employeeId} — ${r.employeeName}` },
  { key: 'project', header: 'Project', render: (r) => r.projectCode },
  { key: 'date', header: 'Date', render: (r) => r.workDate },
  { key: 'task', header: 'Task', render: (r) => r.taskTitle },
  { key: 'hours', header: 'Hours', align: 'right', render: (r) => r.hoursSpent },
  {
    key: 'status',
    header: 'Row status',
    render: (r) =>
      r.status === 'valid' ? (
        <span className="inline-flex items-center gap-1 text-emerald-700">
          <CheckCircle2 className="h-3.5 w-3.5" /> Valid
        </span>
      ) : (
        <span className="inline-flex items-center gap-1 text-rose-600">
          <AlertTriangle className="h-3.5 w-3.5" /> Invalid
        </span>
      ),
  },
  { key: 'errors', header: 'Errors', render: (r) => (r.errors.length ? <span className="text-rose-600">{r.errors.join('; ')}</span> : '—') },
];

/** Two-step CSV upload: pick a file and validate it, review the preview, then confirm the import. */
export function UploadWorkProgressModal({ open, onClose, onImported }: UploadWorkProgressModalProps) {
  const toast = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<WorkProgressUploadPreview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setFile(null);
    setPreview(null);
    setError(null);
    if (fileInput.current) fileInput.current.value = '';
  };

  const close = () => {
    reset();
    onClose();
  };

  const handleUpload = async () => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      setPreview(await workProgressService.upload(file));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not upload the file.');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirm = async () => {
    if (!preview) return;
    setBusy(true);
    try {
      const result = await workProgressService.confirmBatch(preview.batchId);
      toast.success('Work progress imported', `${result.imported} record${result.imported === 1 ? '' : 's'} imported${result.failed ? `, ${result.failed} failed` : ''}.`);
      reset();
      onImported();
    } catch (err) {
      toast.error('Import failed', err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadErrors = async () => {
    if (!preview) return;
    try {
      await workProgressService.downloadErrors(preview.batchId);
    } catch (err) {
      toast.error('Could not download the error report', err instanceof Error ? err.message : undefined);
    }
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title="Upload work progress"
      description="Upload one consolidated CSV with your team's task updates."
      size="xl"
      footer={
        preview ? (
          <>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            {preview.invalidRows > 0 && (
              <Button variant="secondary" icon={Download} onClick={handleDownloadErrors}>
                Download error report
              </Button>
            )}
            <Button onClick={handleConfirm} loading={busy} disabled={preview.validRows === 0}>
              Confirm import ({preview.validRows} valid)
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            <Button icon={Upload} onClick={handleUpload} loading={busy} disabled={!file}>
              Upload &amp; validate
            </Button>
          </>
        )
      }
    >
      {!preview ? (
        <div className="space-y-4">
          <Field label="CSV file" hint="employee_id, employee_name, project_code, work_date, task_title, work_description, hours_spent, work_status, blockers, next_day_plan">
            <input
              ref={fileInput}
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              className="block w-full rounded-md border border-slate-300 bg-white text-sm text-slate-700 file:mr-3 file:rounded file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-slate-700 hover:file:bg-slate-200"
            />
          </Field>
          {error && (
            <Alert tone="danger" icon={AlertTriangle} title="Upload failed">
              {error}
            </Alert>
          )}
          {busy && (
            <div className="flex justify-center py-4">
              <Spinner label="Validating…" />
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-4 text-sm">
            <span className="font-medium text-slate-800">{preview.totalRows} rows</span>
            <span className="text-emerald-700">{preview.validRows} valid</span>
            <span className={cn(preview.invalidRows > 0 ? 'text-rose-600' : 'text-slate-500')}>{preview.invalidRows} invalid</span>
          </div>
          <DataTable
            columns={COLUMNS}
            rows={preview.rows}
            rowKey={(r) => String(r.rowNumber)}
            rowClassName={(r) => (r.status === 'invalid' ? 'bg-rose-50/60' : undefined)}
            emptyTitle="No rows parsed"
          />
        </div>
      )}
    </Modal>
  );
}
