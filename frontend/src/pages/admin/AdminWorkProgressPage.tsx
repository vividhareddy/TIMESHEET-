import { PageHeader } from '@/components/common/Misc';
import { WorkProgressView } from '@/components/workProgress/WorkProgressView';

export function AdminWorkProgressPage() {
  return (
    <div>
      <PageHeader title="Work Progress" description="Task updates uploaded by managers across the organisation." />
      <WorkProgressView />
    </div>
  );
}
