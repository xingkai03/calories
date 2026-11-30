import { addDays, todayISO, type TrackerData } from './model.ts';
import { effectiveBurned, latestCompletedGarminDay, type GarminDay } from './garmin.ts';

function finite(value: number, label: string, nonNegative = false): number {
  if (!Number.isFinite(value) || (nonNegative && value < 0)) throw new Error(`Invalid ${label}.`);
  return value;
}

/** Most a deficit target may plan per day (used by the Trends planner). */
export const MAX_DAILY_DEFICIT = 1000;
/** Each logged day's difference from its budget is paid back in this many equal parts. */
export const CARRY_SPREAD_DAYS = 7;
/** Most carry may take off one day's budget. Debt beyond this waits for later days, so a big balance is spread over more days. */
export const MAX_DAILY_CARRY_CUT = 500;

/** A day's food budget: base budget plus the carry spread in from earlier days, never below 0. */
export function adjustedBudget(burned: number, deficit: number, carryIn = 0) {
  finite(burned, 'calories burned', true);
  finite(deficit, 'deficit target', true);
  finite(carryIn, 'carried calorie balance');
  const baseBudget = Math.max(0, burned - deficit);
  const rawBudget = finite(baseBudget + carryIn, 'adjusted calorie budget');
  const budget = Math.max(0, rawBudget);
  const deferredDebt = finite(budget - rawBudget, 'deferred calorie debt');
  return { baseBudget, carryIn, rawBudget, budget, deferredDebt };
}

export interface BalanceDay extends ReturnType<typeof adjustedBudget> {
  date: string;
  eaten: number;
  /** rawBudget − eaten: what this day adds to the next 7 days (+ under budget, − over). */
  difference: number;
  /** Carry still to be applied to later days after this day. */
  balance: number;
  available: boolean;
  settled: boolean;
}
/** resets are the days, oldest first, whose carry starts again from 0: earlier days add nothing to them or later days. */
export interface CalorieLedger { days: Record<string, BalanceDay>; completed: BalanceDay[]; provisional?: BalanceDay; resets: readonly string[] }

/** The running balance can be reset to 0 once per calendar month. */
export function carryResetUsed(data: TrackerData, day: string): string | undefined {
  const last = data.carryResets?.at(-1);
  return last !== undefined && last.slice(0, 7) === day.slice(0, 7) ? last : undefined;
}
export function canResetCarry(data: TrackerData, day: string): boolean {
  const last = data.carryResets?.at(-1);
  return carryResetUsed(data, day) === undefined && (last === undefined || last < day);
}
/** Resets the carry to 0 from `day` on: that day and later days get nothing from earlier days. */
export function resetCarry(data: TrackerData, day: string): TrackerData {
  if (!canResetCarry(data, day)) throw new Error('The carry can be reset once a month.');
  return { ...data, carryResets: [...(data.carryResets ?? []), day] };
}
/** The first day of the month after `day`, when the next reset becomes available. */
export function nextCarryReset(day: string): string {
  const [year, month] = day.split('-').map(Number);
  return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
}

/** The latest reset on or before `date`; days before it add nothing to `date`. */
function resetBefore(date: string, ledger: CalorieLedger): string | undefined {
  let found: string | undefined;
  for (const reset of ledger.resets) { if (reset <= date) found = reset; else break; }
  return found;
}

/** Each day's difference is spread evenly over the next 7 days, but no day loses more than MAX_DAILY_CARRY_CUT to carry.
 * Unlogged days and planned future meals add nothing; today's difference only previews later days.
 * Derive everything from recorded intake, each day's targets and the latest burned readings,
 * so edits and Garmin corrections propagate without storing or counting carry twice. */
export function calorieLedger(data: TrackerData, garminDays: readonly GarminDay[], currentDay = todayISO()): CalorieLedger {
  const eaten = new Map<string, number>();
  for (const entry of data.entries) eaten.set(entry.date, finite((eaten.get(entry.date) ?? 0) + finite(entry.calories, 'logged calories', true), 'daily logged calories'));
  const imported = new Map(garminDays.map(day => [day.date, day]));
  const latestResting = latestCompletedGarminDay(garminDays, currentDay);
  const days: Record<string, BalanceDay> = {};
  const completed: BalanceDay[] = [];
  let provisional: BalanceDay | undefined;
  const resets = data.carryResets ?? [];
  const ledger: CalorieLedger = { days, completed, resets };
  for (const date of [...eaten.keys()].sort()) {
    const settings = data.days[date] ?? data.defaults;
    const readings = [imported.get(date), imported.get(addDays(date, -1)), latestResting].filter((day): day is GarminDay => day !== undefined);
    const reading = effectiveBurned(date, settings, readings, currentDay);
    const amounts = adjustedBudget(reading.burned, settings.deficit, carryBefore(date, ledger));
    // Measure against the unclamped allowance, so a zero-floored budget never forgives debt.
    const difference = finite(amounts.rawBudget - eaten.get(date)!, 'daily calorie difference');
    const available = !reading.unavailable;
    const row: BalanceDay = { date, ...amounts, eaten: eaten.get(date)!, difference, balance: finite(outstandingAfter(date, ledger, difference), 'running calorie balance'), available, settled: date < currentDay && available };
    days[date] = row;
    if (row.settled) completed.push(row);
    else if (date === currentDay && available) { provisional = row; ledger.provisional = row; }
  }
  return { days, completed, resets, ...(provisional ? { provisional } : {}) };
}

/** Completed logged days, and today once its burn is known, spread into later days, unless a reset since then cleared them. */
function contributing(date: string, ledger: CalorieLedger, reset?: string): BalanceDay | undefined {
  const row = ledger.days[date];
  return row && (row.settled || row === ledger.provisional) && (reset === undefined || date >= reset) ? row : undefined;
}

/** Calendar-day carry schedule for one ledger, filled in date order as days are asked for. */
interface CarryStep { scheduled: number; carry: number; backlog: number }
interface CarrySchedule { first: string; last: string; backlog: number; steps: Map<string, CarryStep> }
const schedules = new WeakMap<CalorieLedger, CarrySchedule>();

/** One seventh of each of the previous 7 days' differences, before the daily cut limit. */
function scheduledCarry(date: string, ledger: CalorieLedger): number {
  const reset = resetBefore(date, ledger);
  let total = 0;
  for (let k = 1; k <= CARRY_SPREAD_DAYS; k++) total += contributing(addDays(date, -k), ledger, reset)?.difference ?? 0;
  return total / CARRY_SPREAD_DAYS;
}

const ZERO_STEP: CarryStep = { scheduled: 0, carry: 0, backlog: 0 };

/** The carry a day receives and the debt left waiting after it.
 * A reset day starts with no waiting debt. Each day takes its scheduled share plus any debt still waiting, but never more than MAX_DAILY_CARRY_CUT off its budget;
 * the rest waits for the next day. Rows are only ever added in date order, so earlier steps stay valid. */
export function carryStep(date: string, ledger: CalorieLedger): CarryStep {
  let schedule = schedules.get(ledger);
  if (!schedule) {
    const first = Object.keys(ledger.days).sort()[0];
    if (!first) return ZERO_STEP;
    schedule = { first, last: first, backlog: 0, steps: new Map([[first, { scheduled: 0, carry: 0, backlog: 0 }]]) };
    schedules.set(ledger, schedule);
  }
  if (date <= schedule.first) return date === schedule.first ? schedule.steps.get(date)! : ZERO_STEP;
  while (schedule.last < date) {
    const day = addDays(schedule.last, 1);
    const scheduled = scheduledCarry(day, ledger);
    if (ledger.resets.includes(day)) schedule.backlog = 0;
    const due = scheduled + schedule.backlog;
    const carry = Math.max(-MAX_DAILY_CARRY_CUT, due);
    const left = due - carry;
    schedule.backlog = Math.abs(left) < 1e-9 ? 0 : left;
    schedule.steps.set(day, { scheduled, carry, backlog: schedule.backlog });
    schedule.last = day;
  }
  return schedule.steps.get(date)!;
}

/** The carry a day receives: one seventh of each of the previous 7 days' differences plus waiting debt, at most MAX_DAILY_CARRY_CUT off. */
export function carryBefore(date: string, ledger: CalorieLedger): number {
  return carryStep(date, ledger).carry;
}

/** Carry still owed to (or by) days after `date`, counting `ownDifference` for the day itself. */
export function outstandingAfter(date: string, ledger: CalorieLedger, ownDifference = 0): number {
  const reset = resetBefore(date, ledger);
  let total = ownDifference + carryStep(date, ledger).backlog;
  for (let k = 1; k < CARRY_SPREAD_DAYS; k++) total += (contributing(addDays(date, -k), ledger, reset)?.difference ?? 0) * (CARRY_SPREAD_DAYS - k) / CARRY_SPREAD_DAYS;
  return total;
}
