/**
 * Quiet hours. Pushes below `high` that fall inside them are held, never
 * dropped, and released when the window ends.
 */

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidHHMM(s: string): boolean {
  return HHMM.test(s);
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function toMinutes(hhmm: string): number {
  const m = HHMM.exec(hhmm);
  if (!m) throw new Error(`bad HH:MM: ${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Minutes since local midnight at instant t in time zone tz (plus seconds, for exactness). */
function localClock(t: number, tz: string): { minutes: number; seconds: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(t));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { minutes: get("hour") * 60 + get("minute"), seconds: get("second") };
}

export interface QuietHours {
  start: string | null;
  end: string | null;
  tz: string;
}

function inWindow(minutes: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

export function isQuiet(t: number, q: QuietHours): boolean {
  if (!q.start || !q.end) return false;
  return inWindow(localClock(t, q.tz).minutes, toMinutes(q.start), toMinutes(q.end));
}

/**
 * If t is inside quiet hours, the instant they end; otherwise t itself.
 * Computed by walking forward in local wall-clock minutes, so a DST change
 * during the night shifts the release by at most the DST offset, never skips it.
 */
export function releaseTime(t: number, q: QuietHours): number {
  if (!isQuiet(t, q)) return t;
  const { minutes, seconds } = localClock(t, q.tz);
  const end = toMinutes(q.end!);
  const wait = (end - minutes + 1440) % 1440;
  const candidate = t + wait * 60_000 - seconds * 1000 - (t % 1000);
  // Guard against DST edges: step forward a minute at a time until out of the window.
  let r = candidate;
  for (let i = 0; i < 180 && isQuiet(r, q); i++) r += 60_000;
  return r;
}
