/**
 * Minimal 5-field cron evaluation in an IANA timezone (core engine
 * F4, CORE-ENGINE-DESIGN.md §4). No external dependency: the fields
 * are minute, hour, day-of-month, month, day-of-week, each a
 * comma list of `*`, `a`, `a-b`, `* /n` or `a-b/n` terms.
 *
 * Occurrences are WALL-CLOCK instants in the schedule's timezone:
 * the evaluator asks, for each candidate wall time, what UTC
 * instant it denotes. Two DST consequences, both deliberate:
 * - a wall time that does not exist (spring-forward gap) never
 *   fires — the occurrence is skipped to the next matching wall
 *   time;
 * - a wall time that occurs twice (fall-back overlap) fires
 *   exactly once, at its first (earlier) UTC instant.
 *
 * Day-of-month / day-of-week follow the classic cron rule: when
 * both are restricted (not `*`), a day matches when EITHER does;
 * otherwise both must match.
 */

export interface CronSchedule {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  dayOfMonth: ReadonlySet<number> | null; // null = unrestricted (`*`)
  month: ReadonlySet<number>;
  dayOfWeek: ReadonlySet<number> | null; // null = unrestricted (`*`); 0 = Sunday (7 also accepted)
}

function parseField(
  raw: string,
  min: number,
  max: number,
  label: string,
): { values: Set<number>; unrestricted: boolean } {
  const values = new Set<number>();
  let unrestricted = false;
  for (const term of raw.split(",")) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(term.trim());
    if (!match) throw new Error(`invalid cron ${label} field: "${raw}"`);
    const [, startRaw, endRaw, stepRaw] = match;
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1)
      throw new Error(`invalid cron ${label} step: "${raw}"`);
    let lo: number;
    let hi: number;
    if (startRaw === "*") {
      lo = min;
      hi = max;
      if (endRaw === undefined && stepRaw === undefined) unrestricted = true;
    } else {
      lo = Number(startRaw);
      hi = endRaw === undefined ? lo : Number(endRaw);
    }
    if (lo < min || hi > max || lo > hi) {
      throw new Error(`cron ${label} value out of range [${min},${max}]: "${raw}"`);
    }
    for (let value = lo; value <= hi; value += step) values.add(value);
  }
  if (!values.size) throw new Error(`cron ${label} field selects nothing: "${raw}"`);
  return { values, unrestricted };
}

export function parseCron(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron expression must have exactly 5 fields: "${expression}"`);
  }
  const minute = parseField(fields[0], 0, 59, "minute");
  const hour = parseField(fields[1], 0, 23, "hour");
  const dom = parseField(fields[2], 1, 31, "day-of-month");
  const month = parseField(fields[3], 1, 12, "month");
  const dowRaw = parseField(fields[4], 0, 7, "day-of-week");
  const dow = new Set<number>();
  for (const value of dowRaw.values) dow.add(value === 7 ? 0 : value);
  return {
    minute: minute.values,
    hour: hour.values,
    dayOfMonth: dom.unrestricted ? null : dom.values,
    month: month.values,
    dayOfWeek: dowRaw.unrestricted ? null : dow,
  };
}

export function assertValidTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error(`invalid IANA timezone: "${timezone}"`);
  }
}

interface WallParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();
function formatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function wallPartsAt(instantMs: number, timezone: string): WallParts {
  const parts = formatter(timezone).formatToParts(new Date(instantMs));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: WEEKDAYS[get("weekday")] ?? 0,
  };
}

/**
 * The UTC instant a wall-clock time denotes in `timezone`, or
 * null when the wall time does not exist (spring-forward gap).
 * For an ambiguous wall time (fall-back overlap) the FIRST
 * instant is returned, so an occurrence fires once.
 */
export function zonedWallToUtc(
  wall: { year: number; month: number; day: number; hour: number; minute: number },
  timezone: string,
): number | null {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0);
  let utc = guess;
  for (let i = 0; i < 4; i++) {
    const parts = wallPartsAt(utc, timezone);
    const partsAsUtc = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    const next = utc + (guess - partsAsUtc);
    if (next === utc) break;
    utc = next;
  }
  const check = wallPartsAt(utc, timezone);
  if (
    check.year !== wall.year ||
    check.month !== wall.month ||
    check.day !== wall.day ||
    check.hour !== wall.hour ||
    check.minute !== wall.minute
  ) {
    return null; // nonexistent wall time (gap) — never fires
  }
  // Ambiguity: an instant one hour earlier may denote the same
  // wall time (fall-back overlap). The occurrence belongs to the
  // first instant.
  const earlier = utc - 3_600_000;
  const earlierParts = wallPartsAt(earlier, timezone);
  if (
    earlierParts.year === wall.year &&
    earlierParts.month === wall.month &&
    earlierParts.day === wall.day &&
    earlierParts.hour === wall.hour &&
    earlierParts.minute === wall.minute
  ) {
    return earlier;
  }
  return utc;
}

function dayMatches(schedule: CronSchedule, parts: WallParts): boolean {
  if (!schedule.month.has(parts.month)) return false;
  const domMatch = schedule.dayOfMonth === null || schedule.dayOfMonth.has(parts.day);
  const dowMatch = schedule.dayOfWeek === null || schedule.dayOfWeek.has(parts.weekday);
  if (schedule.dayOfMonth !== null && schedule.dayOfWeek !== null) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

const MAX_SCAN_DAYS = 366 * 5 + 2;

/**
 * The first occurrence strictly after `afterMs`, as a UTC epoch
 * millisecond instant, or null when none exists within five
 * years. Scans wall-clock days in the schedule's timezone, so
 * DST transitions are handled by construction.
 */
export function nextCronOccurrence(
  schedule: CronSchedule,
  timezone: string,
  afterMs: number,
): number | null {
  const start = wallPartsAt(afterMs, timezone);
  const hours = [...schedule.hour].sort((a, b) => a - b);
  const minutes = [...schedule.minute].sort((a, b) => a - b);
  let year = start.year;
  let month = start.month;
  let day = start.day;
  for (let dayIndex = 0; dayIndex < MAX_SCAN_DAYS; dayIndex++) {
    // Probe the day's identity (weekday/month) at its wall noon,
    // which exists on every day including transition days.
    const noonUtc = zonedWallToUtc({ year, month, day, hour: 12, minute: 0 }, timezone);
    if (noonUtc !== null) {
      const dayParts = wallPartsAt(noonUtc, timezone);
      if (dayMatches(schedule, dayParts)) {
        for (const hour of hours) {
          for (const minute of minutes) {
            const utc = zonedWallToUtc({ year, month, day, hour, minute }, timezone);
            if (utc !== null && utc > afterMs) return utc;
          }
        }
      }
    }
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    year = next.getUTCFullYear();
    month = next.getUTCMonth() + 1;
    day = next.getUTCDate();
  }
  return null;
}

/** Every occurrence in (fromExclusive, toInclusive], ascending. */
export function cronOccurrencesBetween(
  schedule: CronSchedule,
  timezone: string,
  fromExclusive: number,
  toInclusive: number,
  limit = 10_000,
): number[] {
  const occurrences: number[] = [];
  let cursor = fromExclusive;
  while (occurrences.length < limit) {
    const next = nextCronOccurrence(schedule, timezone, cursor);
    if (next === null || next > toInclusive) break;
    occurrences.push(next);
    cursor = next;
  }
  return occurrences;
}
