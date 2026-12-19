import type { Block, End, Kind, Parked, Say, Vendor } from "./AskAI.ts";
import * as config from "./Config.ts";
import { get, list as items, rec, text_of } from "./Json.ts";
import type { Used } from "./Memory.ts";
import * as Names from "./Names.ts";
import { Pick, VENDORS } from "./Pick.ts";
import type { Run } from "./Run.ts";
import type { Talk } from "./View.ts";

// subagents (#116): one-off agents an agent spawns for a task, each with
// its own run, its log in its spawner's folder; done once it has reported,
// never woken again

export type Role = { vendor: Vendor | null; model: string | null; effort: string | null };

export type Spawn = { task: string; vendor: string | null; model: string | null; effort: string | null; memory: boolean; mcp: boolean };

type ResolvedSpawn = { task: string; role: Role; memory: boolean; mcp: boolean };

// how it runs, as its spawn had it (Memory.agent_role)
type Spawned = Omit<ResolvedSpawn, "task">;

// starts: the app's own message that starts its turn (restarted.md), sent
// before this log id, in that turn only, never kept in its log (#223)
export type Told = Say & { starts?: number };

// doing: what it does now, since at (a tool's name, thinking, a usage limit)
// used: each vendor:model's last measured context tokens and the log bytes
// at that point; told: its spawner knows of the usage limit it waits for,
// until it goes on (#201)
export type Sub<M> = {
  name    : string;
  role    : Role;
  pick    : Pick | null;
  task    : string;
  view    : Block[];
  replies : string[];
  why     : string | null;
  run     : Run<Told, M>;
  doing   : string;
  at      : number;
  used    : Record<string, Used>;
  bytes   : number;
  count   : number;
  told    : boolean;
  waiting : boolean;
  failed  : boolean;
};

// how it runs or ran: its last pick, else what its spawn recorded
export type How = { model: string; effort: string; pick: Pick | null };

// a subagent's row in the chat list
// queue: the messages it hasn't taken yet; sent: its log's ones it took
// but hasn't answered; limit: the usage limit it waits for, for its page
export type Row = How & { name: string; face: string; task: string; meter: Talk | null; doing: string; at: number; queue: string[]; sent: number[]; limit: Parked | null };

const TASK_SHOWN = 120;

const QUEUED_SHOWN = 4000;

export namespace Sub {

  export function vendors(): Vendor[] {
    const offered = new Set(Pick.models(config.OFFER.catalog, config.OFFER.vendors, config.OFFER.models).map(([v]) => v));
    return VENDORS.filter((v) => offered.has(v));
  }

  // compact configured-model catalog for spawn's description, sorted
  // deterministically so Settings drag order never busts prompt cache
  export function catalog(): string {
    const by_vendor = new Map<Vendor, Map<string, string[]>>();
    for (const [v, m] of Pick.models(config.OFFER.catalog, config.OFFER.vendors, config.OFFER.models)) {
      const levels = m.efforts.length === 0 ? "none" : m.efforts.join(", ");
      const groups = by_vendor.get(v) ?? new Map<string, string[]>();
      by_vendor.set(v, groups);
      const list = groups.get(levels) ?? [];
      if (!list.includes(m.label)) {
        list.push(m.label);
      }
      groups.set(levels, list);
    }
    const lines: string[] = [];
    for (const v of VENDORS) {
      const groups = by_vendor.get(v);
      if (groups === undefined || groups.size === 0) {
        continue;
      }
      const parts = [...groups.entries()]
        .map(([levels, labels]): [string, string] => {
          const sorted = [...labels].sort();
          return [sorted[0], sorted.join(", ") + " (" + levels + ")"];
        })
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, text]) => text);
      lines.push("- " + v + ": " + parts.join("; "));
    }
    return lines.length === 0 ? "" : "\n\nConfigured models:\n" + lines.join("\n");
  }

  export function spawns(args: Record<string, unknown>): Spawn[] | string {
    if (Object.keys(args).some((k) => k !== "tasks")) {
      return "Give vendor, model, and effort per task, in each of tasks: { task, vendor?, model?, effort?, memory?, mcp? }. Nothing started.";
    }
    const out: Spawn[] = [];
    for (const [k, t] of items(args.tasks).entries()) {
      const x: Record<string, unknown> = typeof t === "string" ? { task: t } : rec(t) ? t : {};
      const task = typeof x.task === "string" ? x.task.trim() : "";
      const vendor = x.vendor === undefined || x.vendor === null ? null : text_of(x.vendor);
      const model = x.model === undefined || x.model === null ? null : text_of(x.model);
      const effort = x.effort === undefined || x.effort === null ? null : text_of(x.effort);
      if (task === "") {
        return Sub.refused(k, task, "no task text");
      }
      out.push({ task, vendor, model, effort, memory: x.memory !== false, mcp: x.mcp === true });
    }
    return out.length === 0 ? "No tasks. Nothing started." : out;
  }

  export function resolve(base: Pick, tasks: Spawn[]): ResolvedSpawn[] | string {
    const offered = Pick.models(config.OFFER.catalog, config.OFFER.vendors, config.OFFER.models);
    const valid_vendors = Sub.vendors();
    const out: ResolvedSpawn[] = [];
    for (const [k, t] of tasks.entries()) {
      if (t.vendor !== null && t.model === null) {
        return Sub.refused(k, t.task, "vendor requires model");
      }
      let role: Role;
      let target = Pick.model(config.OFFER.catalog, base.vendor, base.model);
      if (t.vendor === null && t.model === null) {
        role = { vendor: null, model: null, effort: t.effort };
      } else if (t.vendor !== null && t.model !== null) {
        const vendor = valid_vendors.find((v) => v === t.vendor);
        if (vendor === undefined) {
          return Sub.refused(k, t.task, "no configured vendor " + t.vendor + (valid_vendors.length > 0 ? "; one of " + valid_vendors.join(", ") : " (no models configured)"));
        }
        const hit = offered.find(([v, m]) => v === vendor && m.label === t.model);
        if (hit === undefined) {
          const theirs = [...new Set(offered.filter(([v]) => v === vendor).map(([, m]) => m.label))].sort();
          return Sub.refused(k, t.task, "vendor " + vendor + " does not offer model " + t.model + "; offered: " + theirs.join(", "));
        }
        target = hit[1];
        role = { vendor: hit[0], model: hit[1].label, effort: t.effort };
      } else {
        const matches = valid_vendors.flatMap((v) => {
          const hit = offered.find(([ov, m]) => ov === v && m.label === t.model);
          return hit === undefined ? [] : [hit];
        });
        if (matches.length === 0) {
          const all = valid_vendors.map((v) => v + ": " + [...new Set(offered.filter(([ov]) => ov === v).map(([, m]) => m.label))].sort().join(", ")).join("; ");
          return Sub.refused(k, t.task, "no configured model " + String(t.model) + (all === "" ? " (no models configured)" : "; configured: " + all));
        }
        const hit = matches.length === 1 ? matches[0] : matches.find(([v]) => v === base.vendor);
        if (hit === undefined) {
          return Sub.refused(k, t.task, "model " + String(t.model) + " is offered by multiple vendors (" + matches.map(([v]) => v).join(", ") + "); specify vendor");
        }
        target = hit[1];
        role = { vendor: hit[0], model: hit[1].label, effort: t.effort };
      }
      if (t.effort !== null && target !== undefined && !Pick.offers(target, t.effort)) {
        return Sub.refused(k, t.task, Pick.no_effort(target, t.effort));
      }
      out.push({ task: t.task, role, memory: t.memory, mcp: t.mcp });
    }
    return out;
  }

  export function refused(k: number, task: string, why: string): string {
    return "Task " + (k + 1) + (task === "" ? "" : " (" + JSON.stringify(task.length > 60 ? task.slice(0, 60) + "…" : task) + ")") + ": " + why + ". Nothing started.";
  }

  export function old_role(root: { i: number; kind: Kind; text: string } | undefined): Spawned | null {
    if (root?.i !== 0 || root.kind !== "note") {
      return null;
    }
    const m = /^subagent(?: on (\S+))?(?: at effort (\S+))?( without view)?( without MCP tools)?$/.exec(root.text);
    return m === null ? null : { role: { vendor: null, model: m[1] ?? null, effort: m[2] ?? null }, memory: m[3] === undefined, mcp: m[4] === undefined };
  }

  export function role(x: unknown): Spawned | null {
    const [role, memory, mcp] = [get(x, "role"), get(x, "memory"), get(x, "mcp")];
    const [raw_vendor, model, effort] = [get(role, "vendor"), get(role, "model"), get(role, "effort")];
    const ok = (y: unknown): y is string | null => y === null || typeof y === "string";
    const vendor = VENDORS.find((v) => v === raw_vendor) ?? null;
    return ok(raw_vendor === undefined ? null : raw_vendor) && ok(model) && ok(effort) && typeof memory === "boolean" && typeof mcp === "boolean" ? { role: { vendor, model, effort }, memory, mcp } : null;
  }

  // the spawner's pick, with the task's vendor, model and effort; an effort
  // its model no longer has, its model's default; a model the task names runs
  // alone, without the spawner's profile and its fallbacks
  export function pick(base: Pick, role: Role, name: string): Pick {
    let given: Pick | null;
    if (role.model === null) {
      given = base;
    } else if (role.vendor !== null) {
      const hit = Pick.models(config.OFFER.catalog, config.OFFER.vendors, config.OFFER.models).find(([v, m]) => v === role.vendor && m.label === role.model);
      given = hit === undefined ? null : Pick.on(Sub.alone(base), hit[0], hit[1], config.OFFER.efforts, config.OFFER.catalog);
    } else {
      given = Pick.to_model(Sub.alone(base), role.model, config.OFFER);
    }
    if (given === null) {
      const shown = role.vendor === null ? String(role.model) : role.vendor + ":" + String(role.model);
      throw new Error(name + "'s model " + shown + " is no longer offered; spawn another subagent.");
    }
    const model = Pick.model(config.OFFER.catalog, given.vendor, given.model);
    return role.effort === null || model === undefined ? given : Pick.on({ ...given, effort: role.effort }, given.vendor, model);
  }

  // what its report gets from a call: its text, or why it failed, a prompt
  // too long as itself (#88, #89), a usage limit with its model (#201)
  export function ended<M>(sub: Sub<M>, end: End): void {
    const on = end.limits === undefined || sub.pick === null ? "" : " on " + sub.pick.model;
    sub.replies.push(end.ok ? end.text : sub.why ?? "failed" + on + ": " + (end.long === true ? end.why ?? end.text : end.text));
  }

  export function report<M>(sub: Sub<M>): string {
    return "[" + sub.name + "]\n" + (sub.replies.join("\n\n").trim() || "(no reply)");
  }

  // a pick saved before 50 for a model the task named may hold the
  // spawner's profile, which is never its own
  export function how(role: Role, pick: Pick | null): How {
    const shown = pick !== null && role.model !== null ? Sub.alone(pick) : pick;
    return { model: pick?.model ?? role.model ?? "model not recorded", effort: pick?.effort ?? role.effort ?? "", pick: shown };
  }

  export function alone({ vendor, model, effort, speed }: Pick): Pick {
    return { vendor, model, effort, speed };
  }

  export function row<M>(sub: Sub<M>, pick: Pick | null, meter: Talk | null, sent: number[]): Row {
    const task = sub.task.replace(/\s+/g, " ").trim();
    return {
      name   : sub.name,
      face   : Names.name_face(sub.name),
      task   : task.length > TASK_SHOWN ? task.slice(0, TASK_SHOWN) + "…" : task,
      ...Sub.how(sub.role, pick),
      meter,
      doing  : sub.doing,
      at     : sub.at,
      queue  : sub.run.queue.map(({ q }) => (q.text.length > QUEUED_SHOWN ? q.text.slice(0, QUEUED_SHOWN) + "…" : q.text)),
      sent,
      limit  : sub.run.limit,
    };
  }

}
