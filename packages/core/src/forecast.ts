/**
 * The work left, planned forward from today: who should pick up which task
 * next, and when each person runs out of work. Pure, like the rest of core —
 * `today` always arrives as a parameter.
 *
 * It is the baseline project re-run by the same scheduler, with these changes:
 *
 * - **Only To Do and In Progress.** Tasks Jira has finished are gone, and so
 *   are tasks past In Progress (in review, in QA or retest, ready to deploy -
 *   the same rule as the status's "count tasks past To Do and In Progress as
 *   done", `isPastInProgress`): the developer has handed them on, so nobody
 *   needs to pick them up as work. Work still in hand ("In Progress",
 *   "Blocked", "On Hold") stays. They are counted per specialization, because
 *   the tracker's status counts them as work left until they are Done unless
 *   that box is ticked;
 *   `countWaiting: true` plans them too, at their whole estimate, to finish
 *   on the same work as the status. A task with no estimate — in the plan or
 *   in Jira — is only counted, unless `unestimatedDays` gives it one to be
 *   planned on. That includes a plan task skipped for having no estimate
 *   while its Jira issue is still open. A Jira task with no plan task is planned too, on Jira's
 *   estimate, so the finish covers all the work in the initiative, not just
 *   what was planned up front.
 * - **From today, without buffer.** Every remaining task gets its plain
 *   estimate, the same plan days the tracker measures progress in.
 * - **Work someone holds stays with them.** A task in progress in Jira,
 *   assigned to someone on the plan, is booked to that person from today for
 *   what Jira says is left of it (never more than its estimate); they are free
 *   for anything else only once it is done. Work in progress nobody on the
 *   plan holds (unassigned in Jira, or on someone who isn't on the plan) is
 *   handed out before anything else, to whoever is free first, and is their
 *   current work: somebody has started it, so it is never queued behind work
 *   nobody has touched. A task assigned in Jira but not started yet goes to
 *   its assignee too, in its turn. Everything nobody holds is handed out by
 *   the scheduler, and marked as its suggestion. A Jira
 *   assignee is matched to a person by Jira account, by full name, or by a
 *   short name ("Michał K" for "Michał Kowalski") when only one person fits.
 * - **Started work first, low priority last.** Of the work not started yet,
 *   what Jira already has on someone is taken before what nobody holds, and
 *   within each, by Jira priority (highest first; a task's priority is its
 *   most urgent open issue's, and none counts as Medium). The plan's own order
 *   decides between equals, and dependencies still come first.
 *
 * A Jira task with no plan task needs a specialization to be handed out: a
 * label naming one, else a tag in its summary ("[Backend] Wallet API"), else
 * its assignee's, else the one most of its Jira epic's planned tasks have.
 * One with none of those is listed, not guessed.
 *
 * Nothing open drops out of sight: a task with no estimate is named (and, in
 * progress, shown with whoever has it) even though it cannot be laid out, and
 * work in progress Jira has nothing left on keeps its whole estimate.
 *
 * One approximation: a task that depends on a task still in progress is not
 * held back until that one finishes, since the scheduler has no way to say
 * "not before this date" for a single task.
 */

import type {
  Assignment,
  Epic,
  ID,
  JiraIssue,
  Project,
  Team,
  TeamInclusion,
  TaskItem,
  Tracker,
  UnassignedTask,
} from "./types";
import { addDays, fromISO, toISO } from "./dates";
import { includedTeams } from "./teams";
import { runPlan, simulateSpan } from "./scheduling";
import {
  autoTaskMap,
  isPastInProgress,
  jiraIssueEstimate,
  jiraTasks,
  normPerson,
  planOptionsFor,
  teamScope,
  trackedMapping,
  untrackedIssueKeys,
  mustDoTracker,
  withAddedScope,
  trackerStatus,
  type LaidOutFinish,
  type TrackerStatus,
  type TrackerStatusOptions,
} from "./tracking";

/** Stamped on the plan so the same inputs always give the same output. */
const FORECAST_GENERATED_AT = "2000-01-01T00:00:00.000Z";
const DEFAULT_HOURS_PER_DAY = 8;
const EPS = 1e-9;

/** Ids for Jira tasks with no plan task, and the epics that hold them. */
const JIRA_TASK_PREFIX = "__jira__:";
const JIRA_EPIC_PREFIX = "__jira-epic__:";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function num(n: unknown): number {
  const v = Number(n);
  return Number.isFinite(v) ? v : 0;
}

function normSpec(s: string): string {
  return String(s ?? "")
    .trim()
    .toLowerCase();
}

/** One remaining task, placed. `estimateDays` is what is left of it. */
export interface ForecastItem extends Assignment {
  /** The Jira issues this task maps to that are not done yet. */
  jiraKeys: string[];
  /** In progress in Jira and kept with the person working on it. */
  inProgress: boolean;
  /** Who Jira has it assigned to, when anyone. */
  jiraAssignee?: string;
  /**
   * `"jira"` when it is with the person Jira has it on; `"planner"` when
   * nobody held it (or Jira's assignee isn't on the plan) and the scheduler
   * picked who should take it.
   */
  assignedBy: "jira" | "planner";
  /** False for a Jira task with no plan task, planned on Jira's estimate. */
  inPlan: boolean;
  /** Past In Progress (review, QA, ready to deploy), counted as work left
   *  (see options). */
  waiting: boolean;
  /** Under a nice-to-have epic: planned only on request, never in the status
   *  (see `RemainingWorkOptions.includeNiceToHave`). */
  niceToHave: boolean;
  /**
   * Where its estimate came from: the plan, Jira when the plan has none, or
   * `RemainingWorkOptions.unestimatedDays` when neither has one.
   */
  estimateFrom: "plan" | "jira" | "assumed";
  /** One of its open Jira issues is a bug. */
  bug: boolean;
  /** The most urgent priority among its open Jira issues, by name. */
  priority?: string;
  /** Its whole estimate; more than `estimateDays` when Jira says less is left. */
  plannedDays: number;
}

export interface RemainingWorkOptions {
  /**
   * Also plan tasks past In Progress (in review, in QA or retest, ready to
   * deploy; see `isPastInProgress`) as work still to do, at
   * their whole estimate, with their Jira assignee — as the tracker's status
   * counts them, since nothing earns until it is Done. Default false: only
   * To Do and In Progress are planned, as if the rest were closed today.
   */
  countWaiting?: boolean;
  /**
   * Also plan the tracker's nice-to-have epics (`Tracker.niceToHaveEpics`),
   * after and alongside the must-do work. Default false: they are left out,
   * as the status leaves them out.
   */
  includeNiceToHave?: boolean;
  /**
   * Plan tasks with no estimate in the plan or Jira at this many plan days
   * each, instead of only counting them. Absent or 0: they are left out.
   */
  unestimatedDays?: number;
  /**
   * The share of each working day people spend on this work, above 0 and up
   * to 1: 0.8 lays out a 4-day task over 5 working days. For sprint planning,
   * where people count fewer days per sprint than the sprint has. Absent or
   * out of range: 1, every working day.
   */
  capacity?: number;
}

/** An open task with no estimate in the plan or Jira: not laid out. */
export interface UnestimatedTask {
  /** Its first open Jira issue, when it has one. */
  key: string | null;
  name: string;
  specialization: string;
  inProgress: boolean;
  /** The person on the plan Jira has it on, when they could be matched. */
  memberId: ID | null;
  /** Who Jira has it on, matched or not. */
  jiraAssignee?: string;
}

/** One person's share of the work left. */
export interface ForecastPerson {
  memberId: ID;
  name: string;
  specialization: string;
  /**
   * What they are on now: in progress in Jira, either assigned to them or,
   * when nobody on the plan holds it, handed to them first (`assignedBy`
   * `"planner"`).
   */
  current: ForecastItem[];
  /** In progress in Jira with them, but with no estimate to lay out. */
  unestimated: UnestimatedTask[];
  /** The first task planned for them that nobody has started yet. */
  next: ForecastItem | null;
  /** Remaining tasks planned for them, in progress ones included. */
  tasks: number;
  /** Plan days of those tasks. */
  days: number;
  /** The last day of their last task, or null with nothing planned. */
  finish: string | null;
}

export interface RemainingWork {
  /** The day the forecast is laid out from. */
  from: string;
  /** Every remaining task with its person and dates, earliest first. */
  items: ForecastItem[];
  /**
   * Everyone on the project, each specialization together: the one that
   * finishes last first, and within it, latest finish first, idle people last.
   */
  people: ForecastPerson[];
  /** When the last remaining task ends, or null with nothing planned. */
  finish: string | null;
  /**
   * Tasks past In Progress (in review, in QA or retest, ready to deploy; see
   * `isPastInProgress`); planned only with `countWaiting`.
   */
  waitingToClose: {
    tasks: number;
    days: number;
    /** How many of them are in each Jira status, most first. */
    statuses: { status: string; tasks: number }[];
    /** The same, per specialization (as the tasks name it). */
    bySpecialization: { specialization: string; tasks: number; days: number }[];
  };
  /** Whether those were planned as work left. */
  countWaiting: boolean;
  /** Open tasks with no estimate yet, left out of the forecast. */
  unestimated: number;
  /** Tasks with no estimate planned at `unestimatedDays` instead. */
  assumed: number;
  /** Those tasks, named, with who holds them in Jira when anyone does. */
  unestimatedTasks: UnestimatedTask[];
  /** Estimated tasks nobody on the plan can do. */
  unassigned: UnassignedTask[];
  /** Jira tasks with no plan task and no way to tell whose work they are. */
  noSpecialization: { key: string; summary: string }[];
}

interface Person {
  id: ID;
  name: string;
  specialization: string;
  speed: number;
  start: string;
  off: Set<string>;
  jiraAccountId?: string;
}

/** Everyone the project uses, with what booking them needs. */
function projectPeople(project: Project, teams: Team[]): Person[] {
  const out: Person[] = [];
  const inclusions = new Map(
    (project.teamInclusions ?? []).map((inc) => [inc.teamId, inc]),
  );
  const starts = project.memberStarts ?? {};
  const latest = (...dates: (string | undefined)[]) =>
    dates
      .filter((d): d is string => Boolean(d))
      .sort()
      .at(-1)!;
  for (const team of includedTeams(project, teams)) {
    const inc = inclusions.get(team.id);
    const velocity = num(inc?.velocity) > 0 ? num(inc?.velocity) : 1;
    for (const m of team.members) {
      out.push({
        id: m.id,
        name: m.name,
        specialization: m.specialization,
        speed: (num(m.speed) > 0 ? num(m.speed) : 1) * velocity,
        start: latest(project.startDate, starts[m.id], inc?.availableFrom),
        off: new Set(team.offDays?.[m.id] ?? []),
        jiraAccountId: m.jiraAccountId,
      });
    }
  }
  for (const h of project.helpers ?? []) {
    out.push({
      id: h.id,
      name: h.name,
      specialization: h.specialization,
      speed: num(h.speed) > 0 ? num(h.speed) : 1,
      start: latest(project.startDate, h.availableFrom),
      off: new Set(h.offDays ?? []),
    });
  }
  return out;
}

/** What is known about one task from its Jira issues. */
interface TaskState {
  done: boolean;
  awaiting: boolean;
  inProgress: boolean;
  open: JiraIssue[];
  /** Jira's remaining estimate across its open issues, in plan days. */
  jiraLeftDays: number | null;
  /** Jira's estimate across its open issues, in plan days. */
  jiraDays: number;
  assignee?: JiraIssue["assignee"];
  /** One of the open issues is a bug. */
  bug: boolean;
  /** The most urgent priority among the open issues. */
  priority?: string;
}

function taskState(issues: JiraIssue[], hoursPerDay: number): TaskState {
  const open = issues.filter((i) => i.statusCategory !== "done");
  // Handed on is the status's rule too: past In Progress (review, QA,
  // retest, ready to deploy) is no longer the developer's work in hand.
  const working = open.filter(
    (i) => i.statusCategory === "indeterminate" && !isPastInProgress(i),
  );
  const leftSec = open.reduce(
    (sum, i) => sum + Math.max(0, num(i.remainingEstimateSec)),
    0,
  );
  const anyLeft = open.some((i) => i.remainingEstimateSec !== undefined);
  return {
    done: issues.length > 0 && open.length === 0,
    awaiting: open.length > 0 && open.every(isPastInProgress),
    inProgress: working.length > 0,
    open,
    jiraLeftDays: anyLeft ? leftSec / (hoursPerDay * 3600) : null,
    jiraDays: open.reduce(
      (sum, i) => sum + jiraIssueEstimate(i, hoursPerDay).days,
      0,
    ),
    assignee: (working[0] ?? open.find((i) => i.assignee))?.assignee,
    bug: open.some(isBug),
    priority: open
      .map((i) => i.priority)
      .filter((p): p is string => Boolean(p))
      .sort((a, b) => priorityRank(a) - priorityRank(b))[0],
  };
}

function isBug(issue: JiraIssue): boolean {
  return /\bbug\b/i.test(issue.issueType ?? "");
}

/**
 * How urgent a Jira priority is, 0 most: Jira's default scheme (Highest …
 * Lowest) and the older one (Blocker … Trivial). Anything else, and no
 * priority at all, counts as Medium.
 */
export function priorityRank(priority: string | undefined): number {
  switch (normSpec(priority ?? "")) {
    case "highest":
    case "blocker":
    case "critical":
      return 0;
    case "high":
    case "major":
      return 1;
    case "low":
    case "minor":
      return 3;
    case "lowest":
    case "trivial":
      return 4;
    default:
      return 2;
  }
}

/** Ranks per group: everything assigned comes before anything unassigned. */
const UNASSIGNED_RANK = 5;
/** Work in progress nobody on the plan holds: before anything not started. */
const IN_PROGRESS_RANK = -2 * UNASSIGNED_RANK;

/**
 * The one person whose short name fits a Jira display name: same first name,
 * and their last name (often just an initial, "Michał K") starts the Jira
 * one ("Michał Kowalski"). A first name alone matches only when nobody else
 * shares it. Undefined unless exactly one person fits.
 */
function shortNameMatch(
  people: Person[],
  displayName: string,
): Person | undefined {
  const tokens = (s: string) =>
    normPerson(s).replace(/[.,]/g, " ").split(" ").filter(Boolean);
  const jira = tokens(displayName);
  if (jira.length === 0) return undefined;
  const sameFirst = people.filter((p) => tokens(p.name)[0] === jira[0]);
  const fits = sameFirst.filter((p) => {
    const mine = tokens(p.name);
    // A first name alone says nothing once someone else shares it.
    if (mine.length === 1) return sameFirst.length === 1;
    const last = mine[mine.length - 1];
    return jira.length > 1 && jira[jira.length - 1].startsWith(last);
  });
  return fits.length === 1 ? fits[0] : undefined;
}

/** "[Client][Polishing] Wallet" -> ["Client", "Polishing"]. */
function bracketTags(summary: string): string[] {
  return [...summary.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1].trim());
}

function mostCommon(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: string | undefined;
  for (const [v, n] of counts) {
    if (best === undefined || n > (counts.get(best) ?? 0)) best = v;
  }
  return best;
}

/**
 * Plan the work left from `today`. Null without Jira data to say what is done.
 */
export function remainingWork(
  tracker: Tracker,
  project: Project,
  teams: Team[],
  today: string,
  options: RemainingWorkOptions = {},
): RemainingWork | null {
  const countWaiting = options.countWaiting ?? false;
  const assumedDays =
    num(options.unestimatedDays) > 0 ? num(options.unestimatedDays) : 0;
  const capacity =
    num(options.capacity) > 0 && num(options.capacity) < 1
      ? num(options.capacity)
      : 1;
  // Issues under nice-to-have epics, to mark the work they become.
  const niceKeys = options.includeNiceToHave
    ? untrackedIssueKeys(tracker.snapshot, tracker.niceToHaveEpics)
    : new Set<string>();
  const isNice = (keys: string[]) => keys.some((k) => niceKeys.has(k));
  if (!options.includeNiceToHave) tracker = mustDoTracker(tracker);
  const scoped = teamScope(tracker, project, teams);
  if (scoped) {
    tracker = scoped.tracker;
    project = scoped.project;
  }
  const snapshot = tracker.snapshot;
  if (!snapshot) return null;
  const hoursPerDay =
    num(tracker.hoursPerDay) > 0
      ? num(tracker.hoursPerDay)
      : DEFAULT_HOURS_PER_DAY;

  const tracked = trackedMapping(tracker);
  const withScope = withAddedScope(
    project,
    snapshot,
    tracked.taskMap,
    tracked.addedScope,
    tracker.hoursPerDay,
  );
  project = withScope.project;
  const map = autoTaskMap(project, snapshot, withScope.taskMap);
  const skip = untrackedIssueKeys(snapshot, tracker.untrackedEpics);
  const issuesOf = new Map<ID, JiraIssue[]>();
  for (const issue of jiraTasks(snapshot)) {
    const id = map[issue.key];
    if (typeof id !== "string") continue;
    const list = issuesOf.get(id);
    if (list) list.push(issue);
    else issuesOf.set(id, [issue]);
  }

  const people = projectPeople(project, teams).map((p) => ({
    ...p,
    speed: p.speed * capacity,
  }));
  const byAccount = new Map<string, Person>();
  const byName = new Map<string, Person>();
  for (const p of people) {
    if (p.jiraAccountId && !byAccount.has(p.jiraAccountId)) {
      byAccount.set(p.jiraAccountId, p);
    }
    const key = normPerson(p.name);
    if (key && !byName.has(key)) byName.set(key, p);
  }
  const personFor = (assignee: JiraIssue["assignee"]): Person | undefined =>
    assignee
      ? (byAccount.get(assignee.accountId) ??
        byName.get(normPerson(assignee.displayName)) ??
        shortNameMatch(people, assignee.displayName))
      : undefined;

  const waitingToClose = { tasks: 0, days: 0 };
  const waitingStatuses = new Map<string, number>();
  const waitingBySpec = new Map<
    string,
    { specialization: string; tasks: number; days: number }
  >();
  const unestimatedTasks: UnestimatedTask[] = [];
  const states = new Map<ID, TaskState>();
  const estimates = new Map<
    ID,
    { days: number; from: "plan" | "jira" | "assumed" }
  >();
  const inPlan = new Set<ID>();
  // Tasks someone already holds in Jira, for the scheduler to respect.
  const assignees: { [taskId: string]: ID } = {};
  // The order the scheduler takes them in: assigned first, then priority.
  const rank: { [taskId: string]: number } = {};
  let assumed = 0;
  // Each person's next free day, moved on by work they already have.
  const freeFrom = new Map<ID, string>();
  const pinned: ForecastItem[] = [];

  /**
   * Decide what happens to one open task: left out, booked to whoever has it
   * in progress, or returned for the scheduler with what is left of it.
   */
  const place = (
    task: TaskItem,
    epic: { id: ID; name: string },
    state: TaskState,
    estimate: number,
    from: "plan" | "jira" | "assumed",
  ): TaskItem | null => {
    if (state.awaiting) {
      waitingToClose.tasks++;
      waitingToClose.days += Math.max(0, estimate);
      const status = String(state.open[0]?.status ?? "");
      waitingStatuses.set(status, (waitingStatuses.get(status) ?? 0) + 1);
      const spec = waitingBySpec.get(task.specialization) ?? {
        specialization: task.specialization,
        tasks: 0,
        days: 0,
      };
      spec.tasks++;
      spec.days += Math.max(0, estimate);
      waitingBySpec.set(task.specialization, spec);
      if (!countWaiting) return null;
    }
    const person = personFor(state.assignee);
    if (estimate <= EPS && assumedDays > 0) {
      estimate = assumedDays;
      from = "assumed";
      assumed++;
    }
    if (estimate <= EPS) {
      unestimatedTasks.push({
        key: state.open[0]?.key ?? null,
        name: task.name,
        specialization: task.specialization,
        inProgress: state.inProgress,
        memberId: person?.id ?? null,
        jiraAssignee: state.assignee?.displayName,
      });
      return null;
    }
    states.set(task.id, state);
    estimates.set(task.id, { days: estimate, from });
    // Started work: what Jira says is left of it, never more than planned.
    // Nothing left in Jira on work still in progress means it has overrun
    // its estimate, not that it is done: it keeps its whole estimate, as the
    // status counts it, rather than dropping out of sight.
    const remaining =
      state.inProgress &&
      state.jiraLeftDays !== null &&
      state.jiraLeftDays > EPS
        ? Math.min(estimate, state.jiraLeftDays)
        : estimate;
    if (person && state.inProgress) {
      const fromDay = [today, person.start, freeFrom.get(person.id) ?? today]
        .sort()
        .at(-1)!;
      const workDays = Math.max(1, Math.ceil(remaining / person.speed - EPS));
      const span = simulateSpan(fromISO(fromDay), workDays, person.off);
      freeFrom.set(person.id, toISO(addDays(span.end, 1)));
      pinned.push({
        taskId: task.id,
        taskName: task.name,
        epicId: epic.id,
        epicName: epic.name,
        specialization: task.specialization,
        estimateDays: round2(remaining),
        workDays,
        memberId: person.id,
        memberName: person.name,
        start: toISO(span.start),
        end: toISO(span.end),
        jiraKeys: state.open.map((i) => i.key),
        inProgress: true,
        jiraAssignee: state.assignee?.displayName,
        assignedBy: "jira",
        inPlan: inPlan.has(task.id),
        waiting: false,
        niceToHave: isNice(state.open.map((i) => i.key)),
        estimateFrom: from,
        bug: state.bug,
        priority: state.priority,
        plannedDays: round2(estimate),
      });
      return null;
    }
    if (person) assignees[task.id] = person.id;
    rank[task.id] =
      (state.inProgress ? IN_PROGRESS_RANK : person ? 0 : UNASSIGNED_RANK) +
      priorityRank(state.priority);
    // Planned now, whatever it was skipped for. Work already started isn't
    // waiting on its prerequisites any more.
    return {
      ...task,
      excluded: false,
      estimateDays: remaining,
      ...(state.inProgress ? { dependsOn: undefined } : {}),
    };
  };

  const epics: Epic[] = [];
  for (const epic of project.epics) {
    const tasks: TaskItem[] = [];
    for (const t of epic.tasks) {
      const state = taskState(issuesOf.get(t.id) ?? [], hoursPerDay);
      // A task skipped only for want of an estimate — how a plan built from
      // Jira, or scope added from Jira, brings in an issue nobody estimated —
      // is still open work: counted, and planned once it has an estimate.
      // One skipped with an estimate was left out on purpose.
      const unestimatedSkip =
        t.excluded && num(t.estimateDays) <= EPS && state.open.length > 0;
      if (t.excluded && !unestimatedSkip) continue;
      inPlan.add(t.id);
      if (state.done) continue;
      // The plan's estimate, or Jira's when the plan has none yet.
      const fromPlan = num(t.estimateDays) > EPS;
      const estimate = fromPlan ? num(t.estimateDays) : state.jiraDays;
      const placed = place(
        t,
        epic,
        state,
        estimate,
        fromPlan ? "plan" : "jira",
      );
      if (placed) tasks.push(placed);
    }
    epics.push({ ...epic, tasks });
  }

  // Jira tasks with no plan task: planned on Jira's estimate, in the plan
  // epic their Jira epic maps to, or an epic of their own.
  const known = new Map<string, string>();
  for (const p of people) {
    if (p.specialization)
      known.set(normSpec(p.specialization), p.specialization);
  }
  for (const e of project.epics) {
    for (const t of e.tasks) {
      if (t.specialization) {
        known.set(normSpec(t.specialization), t.specialization);
      }
    }
  }
  const specOfTask = new Map<ID, string>();
  for (const e of project.epics) {
    for (const t of e.tasks) specOfTask.set(t.id, t.specialization);
  }
  const noSpecialization: { key: string; summary: string }[] = [];
  const extraEpics: Epic[] = [];
  const seen = new Set<string>();
  for (const jiraEpic of snapshot.epics ?? []) {
    const children = jiraEpic.children ?? [];
    const siblingSpecs = children
      .map((c) => map[c.key])
      .filter((id): id is string => typeof id === "string")
      .map((id) => specOfTask.get(id) ?? "")
      .filter(Boolean);
    const planEpicId = tracker.epicMap?.[jiraEpic.key];
    const home =
      (typeof planEpicId === "string" &&
        epics.find((e) => e.id === planEpicId)) ||
      null;
    const own: Epic = {
      id: JIRA_EPIC_PREFIX + jiraEpic.key,
      name: jiraEpic.summary || jiraEpic.key,
      tasks: [],
    };
    const target = home ?? own;
    for (const issue of children) {
      if (!issue.key || seen.has(issue.key)) continue;
      seen.add(issue.key);
      if (skip.has(issue.key) || typeof map[issue.key] === "string") continue;
      if (issue.statusCategory === "done") continue;
      const state = taskState([issue], hoursPerDay);
      // What the issue says about itself first ("[Backend] Wallet API"),
      // then who has it, then what the rest of its epic is.
      const specialization =
        (issue.labels ?? []).map((l) => known.get(normSpec(l))).find(Boolean) ??
        bracketTags(issue.summary ?? "")
          .map((t) => known.get(normSpec(t)))
          .find(Boolean) ??
        personFor(issue.assignee)?.specialization ??
        mostCommon(siblingSpecs);
      if (
        !specialization &&
        !state.awaiting &&
        (state.jiraDays > EPS || assumedDays > 0)
      ) {
        noSpecialization.push({
          key: issue.key,
          summary: issue.summary || issue.key,
        });
        continue;
      }
      const task: TaskItem = {
        id: JIRA_TASK_PREFIX + issue.key,
        name: issue.summary || issue.key,
        estimateDays: state.jiraDays,
        specialization: specialization ?? "",
        excluded: false,
      };
      const placed = place(task, target, state, state.jiraDays, "jira");
      if (placed) target.tasks.push(placed);
    }
    if (!home && own.tasks.length > 0) extraEpics.push(own);
  }

  // Prerequisites that are done, waiting to be closed or in someone's hands
  // already are no longer in the way.
  const allEpics = [...epics, ...extraEpics].filter((e) => e.tasks.length > 0);
  const planned = new Set(allEpics.flatMap((e) => e.tasks.map((t) => t.id)));
  const plannedEpics = new Set(allEpics.map((e) => e.id));
  const extraIds = extraEpics.map((e) => e.id);
  const forward: Project = {
    ...project,
    startDate: today,
    buffer: 0,
    plan: null,
    memberStarts: {
      ...(project.memberStarts ?? {}),
      ...Object.fromEntries(
        [...freeFrom].map(([id, day]) => {
          const own = project.memberStarts?.[id];
          return [id, own && own > day ? own : day];
        }),
      ),
    },
    // A team scoped to some epics may also take work Jira added outside them.
    // Capacity scales each team's velocity, so the scheduler sees it too.
    teamInclusions: (capacity < 1
      ? (project.teamInclusions ??
        teams.map((t): TeamInclusion => ({ teamId: t.id })))
      : project.teamInclusions
    )?.map((inc) => {
      const scoped =
        inc.epicIds && inc.epicIds.length > 0 && !inc.exclusive
          ? { ...inc, epicIds: [...inc.epicIds, ...extraIds] }
          : inc;
      return capacity < 1
        ? {
            ...scoped,
            velocity:
              (num(inc.velocity) > 0 ? num(inc.velocity) : 1) * capacity,
          }
        : scoped;
    }),
    helpers:
      capacity < 1
        ? project.helpers?.map((h) => ({
            ...h,
            speed: (num(h.speed) > 0 ? num(h.speed) : 1) * capacity,
          }))
        : project.helpers,
    epics: allEpics.map((e) => ({
      ...e,
      dependsOn: e.dependsOn?.filter((id) => plannedEpics.has(id)),
      tasks: e.tasks.map((t) =>
        t.dependsOn
          ? { ...t, dependsOn: t.dependsOn.filter((id) => planned.has(id)) }
          : t,
      ),
    })),
  };
  const plan = runPlan(forward, teams, FORECAST_GENERATED_AT, {
    ...planOptionsFor(project),
    assignees,
    rank,
  });

  const items: ForecastItem[] = [
    ...pinned,
    ...plan.assignments.map((a): ForecastItem => {
      const state = states.get(a.taskId);
      return {
        ...a,
        jiraKeys: state?.open.map((i) => i.key) ?? [],
        inProgress: state?.inProgress ?? false,
        jiraAssignee: state?.assignee?.displayName,
        assignedBy: assignees[a.taskId] === a.memberId ? "jira" : "planner",
        inPlan: inPlan.has(a.taskId),
        waiting: state?.awaiting ?? false,
        niceToHave: isNice(state?.open.map((i) => i.key) ?? []),
        estimateFrom: estimates.get(a.taskId)?.from ?? "plan",
        bug: state?.bug ?? false,
        priority: state?.priority,
        plannedDays: round2(estimates.get(a.taskId)?.days ?? a.estimateDays),
      };
    }),
  ].sort(
    (a, b) =>
      a.start.localeCompare(b.start) ||
      a.memberName.localeCompare(b.memberName),
  );

  // Everyone on the teams, plus helpers who were given work.
  const roster = new Map<ID, { name: string; specialization: string }>();
  const helperIds = new Set((project.helpers ?? []).map((h) => h.id));
  for (const p of people) {
    if (helperIds.has(p.id)) continue;
    roster.set(p.id, { name: p.name, specialization: p.specialization });
  }
  for (const a of items) {
    if (!roster.has(a.memberId)) {
      const p = people.find((x) => x.id === a.memberId);
      roster.set(a.memberId, {
        name: a.memberName,
        specialization: p?.specialization ?? a.specialization,
      });
    }
  }
  const forecastPeople = [...roster].map(([id, who]): ForecastPerson => {
    const mine = items.filter((a) => a.memberId === id);
    // Started work, whether Jira has it on them or it was handed to them.
    const current = mine.filter((a) => a.inProgress);
    return {
      memberId: id,
      name: who.name,
      specialization: who.specialization,
      current,
      unestimated: unestimatedTasks.filter(
        (u) => u.inProgress && u.memberId === id,
      ),
      next: mine.find((a) => !current.includes(a)) ?? null,
      tasks: mine.length,
      days: round2(mine.reduce((sum, a) => sum + a.estimateDays, 0)),
      finish: mine.reduce<string | null>(
        (max, a) => (max === null || a.end > max ? a.end : max),
        null,
      ),
    };
  });
  // Each specialization together, the one that finishes last on top; within
  // one, whoever finishes last first and anyone idle at the bottom.
  const groupFinish = new Map<string, string>();
  for (const p of forecastPeople) {
    const key = normSpec(p.specialization);
    const finish = p.finish ?? "";
    if (finish > (groupFinish.get(key) ?? "")) groupFinish.set(key, finish);
  }
  forecastPeople.sort((a, b) => {
    const ga = normSpec(a.specialization);
    const gb = normSpec(b.specialization);
    return (
      (groupFinish.get(gb) ?? "").localeCompare(groupFinish.get(ga) ?? "") ||
      ga.localeCompare(gb) ||
      (b.finish ?? "").localeCompare(a.finish ?? "") ||
      a.name.localeCompare(b.name)
    );
  });

  return {
    from: today,
    items,
    people: forecastPeople,
    finish: items.reduce<string | null>(
      (max, a) => (max === null || a.end > max ? a.end : max),
      null,
    ),
    waitingToClose: {
      tasks: waitingToClose.tasks,
      days: round2(waitingToClose.days),
      statuses: [...waitingStatuses]
        .map(([status, tasks]) => ({ status, tasks }))
        .sort((a, b) => b.tasks - a.tasks),
      bySpecialization: [...waitingBySpec.values()].map((w) => ({
        ...w,
        days: round2(w.days),
      })),
    },
    countWaiting,
    unestimated: unestimatedTasks.length,
    assumed,
    unestimatedTasks,
    unassigned: plan.unassigned,
    noSpecialization,
  };
}

/**
 * When each specialization's people are done in this forecast: the latest
 * `finish` among them, exactly as Work left's group header ("Client · 3
 * people · done by") reads it. A task someone of another specialization holds
 * (Client tasks on a tester) is that person's work: it counts towards their
 * group, and is named under its own specialization as `heldElsewhere`.
 * Nice-to-have work is never there unless the forecast was asked to plan it.
 */
export function laidOutFinishes(work: RemainingWork): LaidOutFinish[] {
  const out = new Map<string, LaidOutFinish>();
  const entry = (specialization: string): LaidOutFinish => {
    const key = normSpec(specialization);
    let e = out.get(key);
    if (!e) {
      e = { specialization, finish: null, people: [] };
      out.set(key, e);
    }
    return e;
  };
  for (const p of work.people) {
    const e = entry(p.specialization);
    if (!p.finish) continue;
    if (e.finish === null || p.finish > e.finish) {
      e.finish = p.finish;
      e.people = [p.name];
    } else if (p.finish === e.finish) {
      e.people.push(p.name);
    }
  }
  const byId = new Map(work.people.map((p) => [p.memberId, p]));
  for (const a of work.items) {
    if (a.niceToHave) continue;
    const person = byId.get(a.memberId);
    if (!person) continue;
    if (normSpec(person.specialization) === normSpec(a.specialization)) {
      continue;
    }
    const e = entry(a.specialization);
    const held = (e.heldElsewhere ??= { tasks: 0, finish: a.end, people: [] });
    held.tasks++;
    if (a.end > held.finish) held.finish = a.end;
    if (!held.people.some((x) => x.name === person.name)) {
      held.people.push({
        name: person.name,
        specialization: person.specialization,
      });
    }
  }
  return [...out.values()].filter((e) => e.finish !== null || e.heldElsewhere);
}

/**
 * {@link trackerStatus} read from Work left: each development
 * specialization finishes when Work left (as the Work left view shows it by
 * default: To Do and In Progress, must-do work, tasks with no estimate as
 * `options.unestimatedDays` says) has its people's last task done, earlier
 * or later than the plan's pace or an even split would put it. See
 * `SpecializationStatus.laidOut`.
 *
 * Tasks past In Progress are not laid out, as in the view: the developer has
 * handed them on, so they don't hold development's finish back. Read with
 * "Count tasks past To Do and In Progress as done" ticked, they are closed in
 * `tracker` already, so nothing changes.
 */
export function laidOutStatus(
  tracker: Tracker,
  project: Project | undefined,
  teams: Team[],
  today: string,
  options: TrackerStatusOptions = {},
): TrackerStatus {
  const work = project
    ? remainingWork(tracker, project, teams, today, {
        unestimatedDays: options.unestimatedDays,
      })
    : null;
  return trackerStatus(tracker, project, teams, today, {
    ...options,
    laidOut: work ? laidOutFinishes(work) : options.laidOut,
  });
}
