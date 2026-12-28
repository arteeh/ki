import { err_why } from "./Err.ts";
import { text_of } from "./Json.ts";

type TimerWhen = "fail" | "output";
type TimerOffline = "fail" | "defer" | "skip";
export type TimerLast = { at: string; ok: boolean; woke: boolean; note?: string };

export type Timer = {
  id       : string;
  text     : string;
  at       : string;
  cron     : string | null;
  zone     : string;
  to?      : string;
  device?  : string;
  command? : string;
  when?    : TimerWhen;
  offline? : TimerOffline;
  timeout? : number;
  pending? : boolean;
  last?    : TimerLast;
};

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

export function timer_wall(ms: number, zone: string): Wall | null {
  if (!Number.isFinite(ms) || !zone_ok(zone)) {
    return null;
  }
  return wall(ms, zone);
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

export function timer_new(args: Record<string, unknown>, now: number): Timer | string {
  const text = text_of(args.message).trim();
  const zone = text_of(args.zone);
  const [at, cron] = [args.at, args.cron].map((x) => (x === undefined || x === null || x === "" ? null : text_of(x)));
  const opt_str = (v: unknown): { ok: true; val: string | null } | { ok: false } => {
    if (v === undefined || v === null) {
      return { ok: true, val: null };
    }
    if (typeof v !== "string") {
      return { ok: false };
    }
    const s = v.trim();
    return { ok: true, val: s === "" ? null : s };
  };
  const to_opt = opt_str(args.to);
  const dev_opt = opt_str(args.device);
  const cmd_opt = opt_str(args.command);
  const when_opt = opt_str(args.when);
  const off_opt = opt_str(args.offline);
  const has_timeout = args.timeout !== undefined && args.timeout !== null && !(typeof args.timeout === "string" && args.timeout.trim() === "");
  if (!to_opt.ok) {
    return "to must be a non-empty agent name or ID.";
  }
  if (!dev_opt.ok) {
    return "device must be a non-empty device name.";
  }
  if (!cmd_opt.ok) {
    return "command must be a non-empty shell command.";
  }
  const to = to_opt.val;
  const device = dev_opt.val;
  const command = cmd_opt.val;
  const when_raw = when_opt.ok ? when_opt.val : undefined;
  const offline_raw = off_opt.ok ? off_opt.val : undefined;
  const is_to = to !== null;
  const is_cmd = device !== null || command !== null;
  if (is_to && is_cmd) {
    return "to and device/command are mutually exclusive.";
  }
  if ((device === null) !== (command === null)) {
    return "device and command must be provided together.";
  }
  if (!is_cmd && (!when_opt.ok || when_raw !== null || !off_opt.ok || offline_raw !== null || has_timeout)) {
    return "when, offline, and timeout are only valid with device and command.";
  }
  let when: TimerWhen | undefined;
  let offline: TimerOffline | undefined;
  let timeout: number | undefined;
  if (is_cmd) {
    if (!when_opt.ok || when_raw !== null) {
      if (when_raw !== "fail" && when_raw !== "output") {
        return 'when must be "fail" or "output".';
      }
      when = when_raw;
    }
    if (!off_opt.ok || offline_raw !== null) {
      if (offline_raw !== "fail" && offline_raw !== "defer" && offline_raw !== "skip") {
        return 'offline must be "fail", "defer", or "skip".';
      }
      offline = offline_raw;
    }
    if (has_timeout) {
      if (typeof args.timeout !== "number" || !Number.isInteger(args.timeout) || args.timeout < 1) {
        return "timeout must be a whole number >= 1 (seconds).";
      }
      timeout = args.timeout;
    }
  } else if (text === "") {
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
  return {
    id,
    text,
    at      : new Date(ms).toISOString(),
    cron    : cron === null ? null : cron.trim(),
    zone,
    ...(to === null ? {} : { to }),
    ...(device === null ? {} : { device }),
    ...(command === null ? {} : { command }),
    ...(when === undefined ? {} : { when }),
    ...(offline === undefined ? {} : { offline }),
    ...(timeout === undefined ? {} : { timeout }),
  };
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

function timer_status(t: Timer): string {
  const bits: string[] = [];
  if (t.pending === true) {
    bits.push("pending (device offline)");
  }
  if (t.last !== undefined) {
    const ms = Date.parse(t.last.at);
    const at = Number.isFinite(ms) ? (zone_ok(t.zone) ? wall_show(ms, t.zone) : t.last.at.slice(0, 16).replace("T", " ")) : t.last.at;
    const outcome = t.last.ok ? "ok" : "failed";
    const how = t.last.woke ? "woke" : "silent";
    const note = t.last.note !== undefined && t.last.note !== "" ? ", " + t.last.note : "";
    bits.push("last " + at + ": " + outcome + " (" + how + note + ")");
  }
  return bits.join(" · ");
}

export function timer_line(t: Timer): string {
  const flat = (s: string) => s.replace(/\s+/g, " ");
  const status = timer_status(t);
  const tail = status === "" ? "" : " [" + status + "]";
  if (t.to !== undefined) {
    return t.id + ": " + timer_when(t) + " | to " + t.to + ": " + flat(t.text) + tail;
  }
  if (t.device !== undefined && t.command !== undefined) {
    const opts = [
      t.when === undefined ? "" : "when=" + t.when,
      t.offline === undefined ? "" : "offline=" + t.offline,
      t.timeout === undefined ? "" : "timeout=" + t.timeout + "s",
    ].filter((s) => s !== "");
    const opt = opts.length === 0 ? "" : " (" + opts.join(", ") + ")";
    const note = t.text === "" ? "" : " — " + flat(t.text);
    return t.id + ": " + timer_when(t) + " | on " + t.device + opt + ": $ " + flat(t.command) + note + tail;
  }
  return t.id + ": " + timer_when(t) + ": " + flat(t.text) + tail;
}
