import { err_why } from "./Err.ts";
import { text_of } from "./Json.ts";

export type Timer = { id: string; text: string; at: string; cron: string | null; zone: string };

type Wall = { y: number; mo: number; d: number; h: number; mi: number };

const LATE = 60000;

const MINUTE = 60000;

const CLOCKS = new Map<string, Intl.DateTimeFormat>();

function clock(zone: string): Intl.DateTimeFormat | null {
  const had = CLOCKS.get(zone);
  if (had !== undefined) {
    return had;
  }
  try {
    const fields = { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" } as const;
    const made = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", ...fields });
    CLOCKS.set(zone, made);
    return made;
  } catch {
    return null;
  }
}

function zone_ok(zone: string): boolean {
  return zone !== "" && clock(zone) !== null;
}

function wall(ms: number, zone: string): Wall {
  const c = clock(zone);
  if (c === null) {
    throw new Error("no time zone " + zone);
  }
  const parts = Object.fromEntries(c.formatToParts(ms).map((p) => [p.type, p.value]));
  return { y: Number(parts.year), mo: Number(parts.month), d: Number(parts.day), h: Number(parts.hour) % 24, mi: Number(parts.minute) };
}

function wall_key(w: Wall): number {
  return (((w.y * 100 + w.mo) * 100 + w.d) * 100 + w.h) * 100 + w.mi;
}

function wall_show(ms: number, zone: string): string {
  const w = wall(ms, zone);
  const two = (n: number) => String(n).padStart(2, "0");
  return w.y + "-" + two(w.mo) + "-" + two(w.d) + " " + two(w.h) + ":" + two(w.mi);
}

function wall_time(w: Wall, zone: string): number | null {
  const want = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
  const key = wall_key(w);
  const off = (ms: number) => {
    const at = wall(ms, zone);
    return Date.UTC(at.y, at.mo - 1, at.d, at.h, at.mi) - Math.floor(ms / MINUTE) * MINUTE;
  };
  const offs = new Set([-26, -14, 0, 14, 26].map((h) => off(want + h * 3600e3)));
  const times = [...offs].map((o) => want - o).filter((ms) => wall_key(wall(ms, zone)) === key);
  return [...new Set(times)].sort((a, b) => a - b)[0] ?? null;
}

function at_read(text: string, zone: string): number | string {
  const m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::\d\d(?:\.\d+)?)?\s*(Z|[+-]\d\d:?\d\d)?$/i.exec(text.trim());
  const [y, mo, d, h, mi] = (m ?? []).slice(1, 6).map(Number);
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (m === null || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || h > 23 || mi > 59) {
    return "No time " + JSON.stringify(text) + ": give YYYY-MM-DD HH:MM.";
  }
  if (m[6] !== undefined) {
    return Date.parse(m.slice(1, 4).join("-") + "T" + m[4] + ":" + m[5] + ":00" + m[6].toUpperCase().replace(/^([+-]\d\d)(\d\d)$/, "$1:$2"));
  }
  const ms = wall_time({ y, mo, d, h, mi }, zone);
  return ms ?? text + " doesn't exist in " + zone + ": a daylight-saving change skips it.";
}

function cron_next(expr: string, zone: string, after: number): number | null | string {
  try {
    return Bun.cron.parse(expr, after, { tz: zone })?.getTime() ?? null;
  } catch (err) {
    return err_why(err);
  }
}

export function timer_new(args: { message?: unknown; at?: unknown; cron?: unknown; zone?: unknown }, now: number): Timer | string {
  const text = text_of(args.message).trim();
  const zone = text_of(args.zone);
  const [at, cron] = [args.at, args.cron].map((x) => (x === undefined || x === null || x === "" ? null : text_of(x)));
  if (text === "") {
    return "A schedule needs a message.";
  }
  if (!zone_ok(zone)) {
    return "No time zone " + JSON.stringify(zone) + ": give an IANA name, such as Europe/Amsterdam or UTC.";
  }
  if ((at === null) === (cron === null)) {
    return "Give either at (once) or cron (again and again), not both or neither.";
  }
  const ms = cron !== null ? cron_next(cron, zone, now) : at !== null ? at_read(at, zone) : null;
  if (typeof ms === "string") {
    return ms;
  }
  if (ms === null || Number.isNaN(ms)) {
    return "That cron never comes.";
  }
  if (ms <= now) {
    return wall_show(ms, zone) + " " + zone + " has passed; it is " + wall_show(now, zone) + " there now.";
  }
  const id = crypto.randomUUID().slice(0, 6);
  return { id, text, at: new Date(ms).toISOString(), cron: cron === null ? null : cron.trim(), zone };
}

export function timer_after(t: Timer, now: number): Timer | null {
  const next = t.cron === null ? null : cron_next(t.cron, t.zone, now);
  return typeof next === "number" ? { ...t, at: new Date(next).toISOString() } : null;
}

export function timer_say(t: Timer, now: number): string {
  const due = Date.parse(t.at);
  const late = now - due > LATE ? "\n\n(Due " + wall_show(due, t.zone) + " " + t.zone + "; it came late, at " + wall_show(now, t.zone) + ".)" : "";
  return "[Timer " + t.id + "]\n" + t.text + late;
}

export function timer_when(t: Timer): string {
  const next = wall_show(Date.parse(t.at), t.zone) + " " + t.zone;
  return t.cron === null ? "once, " + next : "cron " + t.cron + ", next " + next;
}

export function timer_line(t: Timer): string {
  return t.id + ": " + timer_when(t) + ": " + t.text.replace(/\s+/g, " ");
}
