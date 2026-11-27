/**
 * Seeds sample 2026 India and USA holiday calendars — demonstration data only, not an
 * official company-approved holiday policy. Admins can edit or remove any of it afterwards.
 *
 *   npm run seed:holidays                 seed every organisation
 *   npm run seed:holidays -- --org=Acme   seed one organisation by name (required when there is more than one)
 *
 * Safety:
 *  - Each calendar is found-or-created by (organisationId, name) — re-running never creates duplicates.
 *  - Each holiday is found-or-created by (calendarId, date) — the same unique key the API itself enforces.
 *  - Existing holiday documents are never updated: an admin's edits to a seeded holiday (renamed, retyped,
 *    deactivated, ...) are never overwritten by a later run of this script.
 */
import { connectMongo, disconnectMongo } from '../mongo.js';
import { ensureMongoSchema } from '../mongoSchema.js';
import { Calendar, Holiday } from '../models/calendar.js';
import { Organisation } from '../models/organisation.js';

interface SeedHoliday {
  date: string;
  name: string;
}

interface SeedCalendar {
  name: string;
  country: 'IN' | 'US';
  timezone: string;
  holidays: SeedHoliday[];
}

const CALENDARS: SeedCalendar[] = [
  {
    name: 'India',
    country: 'IN',
    timezone: 'Asia/Kolkata',
    holidays: [
      { date: '2026-01-01', name: "New Year's Day" },
      { date: '2026-01-14', name: 'Makar Sankranti' },
      { date: '2026-01-26', name: 'Republic Day' },
      { date: '2026-03-04', name: 'Holi' },
      { date: '2026-04-03', name: 'Good Friday' },
      { date: '2026-08-15', name: 'Independence Day' },
      { date: '2026-10-02', name: 'Gandhi Jayanti' },
      { date: '2026-10-20', name: 'Dussehra' },
      { date: '2026-11-08', name: 'Diwali' },
      { date: '2026-12-25', name: 'Christmas' },
    ],
  },
  {
    name: 'USA',
    country: 'US',
    timezone: 'America/New_York',
    holidays: [
      { date: '2026-01-01', name: "New Year's Day" },
      { date: '2026-01-19', name: 'Martin Luther King Jr. Day' },
      { date: '2026-02-16', name: "Presidents' Day" },
      { date: '2026-05-25', name: 'Memorial Day' },
      { date: '2026-06-19', name: 'Juneteenth' },
      { date: '2026-07-03', name: 'Independence Day (Observed)' },
      { date: '2026-09-07', name: 'Labor Day' },
      { date: '2026-10-12', name: 'Columbus Day' },
      { date: '2026-11-26', name: 'Thanksgiving' },
      { date: '2026-12-25', name: 'Christmas' },
    ],
  },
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

async function seedCalendar(organisationId: string, spec: SeedCalendar): Promise<{ created: boolean; holidaysInserted: number }> {
  let calendar = await Calendar.findOne({ organisationId, name: new RegExp(`^${spec.name}$`, 'i') }).lean<{ _id: string }>();
  let created = false;
  if (!calendar) {
    const doc = await Calendar.create({
      organisationId,
      name: spec.name,
      country: spec.country,
      timezone: spec.timezone,
      workingDays: [1, 2, 3, 4, 5],
      hoursPerDay: 8,
    });
    calendar = { _id: doc._id };
    created = true;
  }

  let holidaysInserted = 0;
  for (const h of spec.holidays) {
    const exists = await Holiday.exists({ calendarId: calendar._id, date: h.date });
    if (exists) continue;
    await Holiday.create({
      calendarId: calendar._id,
      date: h.date,
      name: h.name,
      type: 'public',
      isOptional: false,
      isActive: true,
      description: '',
    });
    holidaysInserted += 1;
  }
  return { created, holidaysInserted };
}

async function main(): Promise<void> {
  await connectMongo();
  await ensureMongoSchema();

  const orgs = await targetOrganisations();
  if (!orgs.length) {
    console.log('No organisations found — nothing to seed. Create an organisation first (sign up an administrator), then re-run this script.');
    return;
  }
  if (orgs.length > 1 && !process.argv.some((a) => a.startsWith('--org='))) {
    console.log(`Found ${orgs.length} organisations: ${orgs.map((o) => o.name).join(', ')}.`);
    console.log('Seeding India and USA 2026 holiday calendars into every one of them. Pass --org=<name> to target just one.');
  }

  for (const org of orgs) {
    console.log(`\nOrganisation: ${org.name}`);
    for (const spec of CALENDARS) {
      const { created, holidaysInserted } = await seedCalendar(org._id, spec);
      console.log(`  ${spec.name} calendar: ${created ? 'created' : 'already existed'}; ${holidaysInserted} holiday(s) inserted${holidaysInserted ? '' : ' (all already present)'}.`);
    }
  }

  console.log('\nDone. Assign employees to these calendars from Admin → Calendars.');
}

main()
  .catch((err) => {
    console.error('[seed:holidays] Failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => void disconnectMongo());
