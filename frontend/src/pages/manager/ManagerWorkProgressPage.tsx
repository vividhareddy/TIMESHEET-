import { useManagedProjects } from '@/hooks/useLookups';
import { PageHeader } from '@/components/common/Misc';
import { WorkProgressView } from '@/components/workProgress/WorkProgressView';

export function ManagerWorkProgressPage() {
  const projects = useManagedProjects();
  return (
    <div>
      <PageHeader title="Work Progress" description="Upload and review your team's daily task updates." />
      <WorkProgressView projectIds={projects.map((p) => p.id)} />
    </div>
  );
}
