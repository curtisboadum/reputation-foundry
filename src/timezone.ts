export type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      weekday: "short",
    });
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = formatter(timeZone).formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "0";
  const hour = Number.parseInt(get("hour"), 10) % 24;
  return {
    year: Number.parseInt(get("year"), 10),
    month: Number.parseInt(get("month"), 10),
    day: Number.parseInt(get("day"), 10),
    hour,
    minute: Number.parseInt(get("minute"), 10),
    second: Number.parseInt(get("second"), 10),
    weekday: WEEKDAYS[get("weekday")] ?? 0,
  };
}

/** Minutes that local wall time is ahead of UTC at the given instant. */
export function offsetMinutes(date: Date, timeZone: string): number {
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - date.getTime()) / 60_000);
}

/** Convert a local wall-clock time in `timeZone` to a UTC instant, handling DST. */
export function zonedTimeToUtc(
  parts: Pick<ZonedParts, "year" | "month" | "day" | "hour" | "minute">,
  timeZone: string,
): Date {
  const naive = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
  let guess = new Date(naive - offsetMinutes(new Date(naive), timeZone) * 60_000);
  const corrected = new Date(naive - offsetMinutes(guess, timeZone) * 60_000);
  if (Math.abs(corrected.getTime() - guess.getTime()) > 60_000) guess = corrected;
  return guess;
}

/**
 * Move `desired` into the next allowed local window. Windows are [startHour, endHour)
 * in the location's own timezone, every day. Returns the original instant when it
 * already falls inside the window.
 */
export function nextAllowedWindow(
  desired: Date,
  timeZone: string,
  startHour: number,
  endHour: number,
): Date {
  const start = Math.min(23, Math.max(0, startHour));
  const end = Math.min(24, Math.max(start + 1, endHour));
  let candidate = new Date(desired.getTime());
  for (let i = 0; i < 10; i += 1) {
    const p = zonedParts(candidate, timeZone);
    if (p.hour >= start && p.hour < end) return candidate;
    if (p.hour < start) {
      candidate = zonedTimeToUtc(
        { year: p.year, month: p.month, day: p.day, hour: start, minute: 0 },
        timeZone,
      );
      return candidate;
    }
    const nextDay = new Date(Date.UTC(p.year, p.month - 1, p.day + 1, 12, 0, 0));
    const np = zonedParts(nextDay, timeZone);
    candidate = zonedTimeToUtc(
      { year: np.year, month: np.month, day: np.day, hour: start, minute: 0 },
      timeZone,
    );
  }
  return candidate;
}

export function localDay(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export function localHour(date: Date, timeZone: string): number {
  return zonedParts(date, timeZone).hour;
}
