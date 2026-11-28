/**
 * Seeds sample leave types (Casual, Sick, Earned, Loss of Pay) — demonstration entitlements only, not
 * an official company-approved leave policy. Admins can edit every value afterwards from Admin → Leave Settings.
 *
 *   npm run seed:leave-types                 seed every organisation
 *   npm run seed:leave-types -- --org=Acme    seed one organisation by name (required when there is more than one)
 *
 * Safety: each leave type is found-or-created by (organisationId, code) — re-running never creates
 * duplicates, and an admin's edits to a seeded type are never overwritten by a later run.
 */
import { connectMongo, disconnectMongo } from '../mongo.js';
import { ensureMongoSchema } from '../mongoSchema.js';
import { LeaveType } from '../models/leave.js';
import { Organisation } from '../models/organisation.js';

interface SeedLeaveType {
  name: string;
  code: string;
  description: string;
  annualEntitlement: number;
  allowHalfDay: boolean;
  requireDocument: boolean;
  allowNegativeBalance: boolean;
  allowCarryForward: boolean;
  maxCarryForward: number;
}

const LEAVE_TYPES: SeedLeaveType[] = [
  { name: 'Casual Leave', code: 'CL', description: 'Short-notice personal leave.', annualEntitlement: 12, allowHalfDay: true, requireDocument: false, allowNegativeBalance: false, allowCarryForward: false, maxCarryForward: 0 },
  { name: 'Sick Leave', code: 'SL', description: 'Leave for illness or medical appointments.', annualEntitlement: 10, allowHalfDay: true, requireDocument: true, allowNegativeBalance: true, allowCarryForward: false, maxCarryForward: 0 },
  { name: 'Earned Leave', code: 'EL', description: 'Planned vacation, earned over the year.', annualEntitlement: 18, allowHalfDay: false, requireDocument: false, allowNegativeBalance: false, allowCarryForward: true, maxCarryForward: 10 },
  { name: 'Loss of Pay', code: 'LOP', description: 'Unpaid leave once other balances are exhausted.', annualEntitlement: 0, allowHalfDay: true, requireDocument: false, allowNegativeBalance: true, allowCarryForward: false, maxCarryForward: 0 },
];

async function targetOrganisations(): Promise<Array<{ _id: string; name: string }>> {
  const orgNameArg = process.argv.find((a) => a.startsWith('--org='))?.slice('--org='.length).trim();
  if (orgNameArg) {
    const org = await Organisation.findOne({ name: new RegExp(`^${orgNameArg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).lean<{ _id: string; name: string }>();
    if (!org) throw new Error(`No organisation named "${orgNameArg}" was found.`);
    return [org];
  }
  return Organisation.find({}).lean<Array<{ _id: string; name: string }>>();
}

async function main(): Promise<void> {
  await connectMongo();
  await ensureMongoSchema();

  const orgs = await targetOrganisations();
  if (!orgs.length) {
    console.log('No organisations found — nothing to seed.');
    return;
  }

  for (const org of orgs) {
    console.log(`\nOrganisation: ${org.name}`);
    for (const spec of LEAVE_TYPES) {
      const existing = await LeaveType.findOne({ organisationId: org._id, code: spec.code }).lean<{ _id: string }>();
      if (existing) {
        console.log(`  ${spec.code}: already exists, left untouched.`);
        continue;
      }
      await LeaveType.create({ organisationId: org._id, ...spec, isActive: true });
      console.log(`  ${spec.code} (${spec.name}): created — ${spec.annualEntitlement} day(s)/year.`);
    }
  }

  console.log('\nDone. Review and adjust entitlements from Admin → Leave Settings before relying on them.');
}

main()
  .catch((err) => {
    console.error('[seed:leave-types] Failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => void disconnectMongo());
