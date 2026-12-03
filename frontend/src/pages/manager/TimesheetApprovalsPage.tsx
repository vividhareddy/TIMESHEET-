import { useManagedProjects } from '@/hooks/useLookups';
import { PageHeader } from '@/components/common/Misc';
import { ApprovalBoard } from '@/components/timesheet/ApprovalBoard';

export function TimesheetApprovalsPage() {
  const projects = useManagedProjects();
  return (
    <div>
      <PageHeader
        title="Timesheet Approvals"
        description="Review weekly submissions. Project Work goes to the project manager. Training and Events go to the reporting manager."
      />
      <ApprovalBoard groupWeeks projectIds={projects.map((p) => p.id)} />
    </div>
  );
}
