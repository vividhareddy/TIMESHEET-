import { PageHeader, EmptyState, ProjectDot } from '@/components/common/Misc';
import { Card, CardHeader } from '@/components/common/Card';
import { AllocationBoard } from '@/components/allocation/AllocationBoard';
import { Select } from '@/components/forms/FormControls';
import { useManagedProjects } from '@/hooks/useLookups';
import { useAppData } from '@/context/AppDataContext';
import { useToast } from '@/context/ToastContext';

export function ProjectAllocationPage() {
  const projects = useManagedProjects();
  const { setProjectOvertimeAcceptance } = useAppData();
  const toast = useToast();

  const toggleOvertime = async (id: string, name: string, accepted: boolean) => {
    try {
      await setProjectOvertimeAcceptance(id, accepted);
      toast.success('Overtime acceptance updated', `${name}: ${accepted ? 'Accepted' : 'Not Accepted'}.`);
    } catch (err) {
      toast.error('Could not update overtime acceptance', err instanceof Error ? err.message : undefined);
    }
  };

  return (
    <div>
      <PageHeader title="Project Allocation" description="Allocate team members to your projects. Capacity includes their allocations on other projects." />
      {projects.length ? (
        <>
          <Card className="mb-5">
            <CardHeader title="Overtime acceptance" description="Whether employees can request or be flagged for overtime on each of your projects." />
            <div className="divide-y divide-slate-100">
              {projects.map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-3 px-5 py-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <ProjectDot color={p.color} />
                    <span className="truncate text-sm font-medium text-slate-800">{p.name}</span>
                    <span className="shrink-0 text-xs text-slate-400">{p.code}</span>
                  </div>
                  <Select
                    value={p.overtimeAccepted ? 'yes' : 'no'}
                    onChange={(e) => toggleOvertime(p.id, p.name, e.target.value === 'yes')}
                    className="h-8 w-auto text-xs"
                  >
                    <option value="no">Not Accepted</option>
                    <option value="yes">Accepted</option>
                  </Select>
                </div>
              ))}
            </div>
          </Card>
          <AllocationBoard projectIds={projects.map((p) => p.id)} />
        </>
      ) : (
        <Card><EmptyState title="No projects assigned" description="You are not the project manager of any project." /></Card>
      )}
    </div>
  );
}
