import { PageHeader } from '@/components/common/Misc';
import { WorkProgressView } from '@/components/workProgress/WorkProgressView';

export function AdminWorkProgressPage() {
  return (
    <div>
      <PageHeader title="Work Progress" description="Daily task updates recorded by employees across the organisation, from their timesheets." />
      <WorkProgressView />
    </div>
  );
}
