/**
 * Read tools for Jira trackers: the reading, the history, and what changed.
 *
 * Everything comes from the tracker as it is stored - its last snapshot, its
 * samples, its maps - so a reading is as fresh as the last Refresh, and every
 * result says when that was. Nothing here talks to Jira. refresh_tracker only
 * picks the trackers; the window refreshes them with its own credentials,
 * which never leave its storage, and {@link finishRefresh} reports the result.
 *
 * The postmortem tool returns facts and links, not conclusions: what was added
 * to the plan, what Jira has that matches nothing, what the plan has that
 * Jira never got, and how estimates moved. The client writes the summary.
 */
import {
  epicTracking,
  jiraTaskTeams,
  jiraTasks,
  laidOutStatus,
  trackerTeams,
  type AppState,
  type ID,
  type JiraIssue,
  type JiraSnapshot,
  type Project,
  type Tracker,
} from "@planner/core";
import { estimateUpdates, secondsToDays, trackerMapping } from "@planner/jira";
import { ToolError, type ToolContext, type ToolOutcome } from "./context";
import { findTracker } from "./resolve";

const DEFAULT_HOURS_PER_DAY = 8;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function issueLink(baseUrl: string, key: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/browse/${encodeURIComponent(key)}`;
}

function projectOf(state: AppState, tracker: Tracker): Project | undefined {
  return tracker.projectId
    ? state.projects.find((p) => p.id === tracker.projectId)
    : undefined;
}

function ageDays(fetchedAt: string | undefined, now: string): number | null {
  if (!fetchedAt) return null;
  const then = Date.parse(fetchedAt);
  const current = Date.parse(now);
  if (!Number.isFinite(then) || !Number.isFinite(current)) return null;
  return Math.floor((current - then) / 86_400_000);
}

export type IssueClass =
  "matched" | "added_scope" | "unmapped" | "untracked" | "nice_to_have";

interface Mapping {
  taskMap: NonNullable<Tracker["taskMap"]>;
  addedScope: NonNullable<Tracker["addedScope"]>;
}

/**
 * The mapping the tracker page shows: the stored one, completed by name
 * matching and tags exactly as a refresh would (see `trackerMapping`).
 */
function effectiveMapping(
  ctx: ToolContext,
  tracker: Tracker,
  project: Project | undefined,
): Mapping {
  if (tracker.snapshot && project) {
    return trackerMapping({
      project,
      teams: ctx.state.teams,
      snapshot: tracker.snapshot,
      tracker,
      tagAliases: ctx.tagAliases,
    });
  }
  return {
    taskMap: tracker.taskMap ?? {},
    addedScope: tracker.addedScope ?? {},
  };
}

interface ClassifiedIssue {
  issue: JiraIssue;
  epic: { key: string; summary: string };
  kind: IssueClass;
  planTaskId?: ID;
  specialization?: string;
}

function classifyIssues(
  tracker: Tracker,
  snapshot: JiraSnapshot,
  mapping: Mapping,
): ClassifiedIssue[] {
  const epicOf = new Map<string, { key: string; summary: string }>();
  for (const epic of snapshot.epics ?? []) {
    for (const child of epic.children ?? []) {
      if (!epicOf.has(child.key)) {
        epicOf.set(child.key, { key: epic.key, summary: epic.summary });
      }
    }
  }
  return jiraTasks(snapshot).map((issue) => {
    const epic = epicOf.get(issue.key) ?? { key: "", summary: "" };
    const tracking = epicTracking(tracker, epic.key);
    if (tracking === "untracked") return { issue, epic, kind: "untracked" };
    const target = mapping.taskMap[issue.key];
    const base: Omit<ClassifiedIssue, "kind"> = { issue, epic };
    if (typeof target === "string") base.planTaskId = target;
    else if (mapping.addedScope[issue.key]) {
      base.specialization = mapping.addedScope[issue.key];
    }
    if (tracking === "niceToHave") return { ...base, kind: "nice_to_have" };
    if (base.planTaskId) return { ...base, kind: "matched" };
    if (base.specialization) return { ...base, kind: "added_scope" };
    return { ...base, kind: "unmapped" };
  });
}

function issueRow(
  c: ClassifiedIssue,
  tracker: Tracker,
  project: Project | undefined,
  teamOf: Map<string, { team: string }>,
) {
  const hours = tracker.hoursPerDay ?? DEFAULT_HOURS_PER_DAY;
  const days = (sec: number | undefined) =>
    sec === undefined ? null : round2(secondsToDays(sec, hours));
  const { issue } = c;
  let planTask:
    | { id: ID; name: string; epicName: string; estimateDays: number }
    | undefined;
  if (c.planTaskId && project) {
    for (const epic of project.epics) {
      const t = epic.tasks.find((x) => x.id === c.planTaskId);
      if (t) {
        planTask = {
          id: t.id,
          name: t.name,
          epicName: epic.name,
          estimateDays: t.estimateDays,
        };
        break;
      }
    }
  }
  return {
    key: issue.key,
    link: issueLink(tracker.baseUrl, issue.key),
    summary: issue.summary,
    issueType: issue.issueType,
    status: issue.status,
    statusCategory: issue.statusCategory,
    classification: c.kind,
    epic: c.epic.key
      ? {
          key: c.epic.key,
          summary: c.epic.summary,
          link: issueLink(tracker.baseUrl, c.epic.key),
        }
      : null,
    ...(planTask ? { planTask } : {}),
    ...(c.specialization ? { specialization: c.specialization } : {}),
    team: teamOf.get(issue.key)?.team ?? issue.team ?? null,
    assignee: issue.assignee?.displayName ?? null,
    ...(issue.labels?.length ? { labels: issue.labels } : {}),
    originalEstimateDays: days(issue.originalEstimateSec),
    spentDays: days(issue.timeSpentSec),
    remainingDays:
      issue.statusCategory === "done" ? 0 : days(issue.remainingEstimateSec),
    ...(issue.startDate ? { startDate: issue.startDate } : {}),
    ...(issue.dueDate ? { dueDate: issue.dueDate } : {}),
    ...(issue.resolutionDate ? { resolvedAt: issue.resolutionDate } : {}),
    ...(issue.sprint ? { sprint: issue.sprint } : {}),
    updatedAt: issue.updated,
  };
}

type IssueRow = ReturnType<typeof issueRow>;

/** Every Jira task of a tracker, classified and linked. */
function trackerIssues(ctx: ToolContext, tracker: Tracker): IssueRow[] {
  const snapshot = tracker.snapshot;
  if (!snapshot) return [];
  const project = projectOf(ctx.state, tracker);
  const mapping = effectiveMapping(ctx, tracker, project);
  const teamOf = project
    ? jiraTaskTeams(snapshot, project, ctx.state.teams, tracker.taskTeams)
    : new Map<string, { team: string }>();
  return classifyIssues(tracker, snapshot, mapping).map((c) =>
    issueRow(c, tracker, project, teamOf),
  );
}

function statusOf(ctx: ToolContext, tracker: Tracker) {
  return laidOutStatus(
    tracker,
    projectOf(ctx.state, tracker),
    ctx.state.teams,
    ctx.today,
  );
}

function countBy(rows: IssueRow[]): Record<IssueClass, number> {
  const out: Record<IssueClass, number> = {
    matched: 0,
    added_scope: 0,
    unmapped: 0,
    untracked: 0,
    nice_to_have: 0,
  };
  for (const r of rows) out[r.classification]++;
  return out;
}

/** One tracker's headline reading, as list_trackers shows it. */
function trackerReading(ctx: ToolContext, t: Tracker) {
  const project = projectOf(ctx.state, t);
  const status = statusOf(ctx, t);
  return {
    id: t.id,
    name: t.name,
    initiativeKey: t.initiativeKey,
    initiativeLink: issueLink(t.baseUrl, t.initiativeKey),
    project: project ? { id: project.id, name: project.name } : null,
    lastRefresh: t.snapshot?.fetchedAt ?? null,
    snapshotAgeDays: ageDays(t.snapshot?.fetchedAt, ctx.now),
    samples: t.samples?.length ?? 0,
    status: status.kind,
    ...(status.reason ? { reason: status.reason } : {}),
    varianceDays: status.varianceDays,
    bufferDays: status.bufferDays,
    bufferUsedDays: status.bufferUsedDays,
    projectedFinish: status.projectedFinish,
    promisedFinish: status.bufferedEnd,
  };
}

export function listTrackers(ctx: ToolContext) {
  return {
    today: ctx.today,
    trackers: (ctx.state.trackers ?? []).map((t) => trackerReading(ctx, t)),
  };
}

/* -------------------------------- refresh -------------------------------- */

/**
 * How one tracker's refresh went, as the window reports it. `failure` is the
 * app's own failure kind ("not-configured", "auth", "unavailable", ...) and
 * `message` the text the app would show in its toast; neither ever carries
 * the credentials.
 */
export type RefreshAttempt =
  | { trackerId: ID; ok: true }
  | { trackerId: ID; ok: false; failure: string; message: string };

/** Pick the trackers to refresh. The window does the refreshing. */
export function refreshTrackerTool(
  ctx: ToolContext,
  args: { tracker?: string; all?: boolean },
): ToolOutcome {
  const trackers = ctx.state.trackers ?? [];
  if (args.all && args.tracker !== undefined) {
    throw new ToolError("Pass either tracker or all: true, not both.");
  }
  if (!args.all && args.tracker === undefined) {
    throw new ToolError(
      "Name the tracker to refresh (its id or exact name; list_trackers lists them), or pass all: true to refresh every tracker.",
    );
  }
  if (args.all && trackers.length === 0) {
    throw new ToolError("There are no trackers to refresh.");
  }
  const trackerIds = args.all
    ? trackers.map((t) => t.id)
    : [findTracker(ctx.state, args.tracker as string).id];
  return { result: null, actions: [], refresh: { trackerIds } };
}

/** Failures the user has to fix in the window; retrying won't help. */
const NEEDS_THE_USER = new Set(["not-configured", "auth", "unavailable"]);

/**
 * The reply to refresh_tracker, once the window has refreshed every tracker
 * it was asked to and the store holds the results. `ctx.state` is the state
 * after the refresh; `before` the state the call started from.
 *
 * Throws a {@link ToolError} when nothing could be refreshed, so the client
 * sees a failed call with the reason rather than a result it might mistake
 * for fresh data.
 */
export function finishRefresh(
  ctx: ToolContext,
  attempts: readonly RefreshAttempt[],
  before: AppState,
): ToolOutcome {
  const previous = new Map(
    (before.trackers ?? []).map((t) => [t.id, t.snapshot?.fetchedAt ?? null]),
  );
  const byId = new Map((ctx.state.trackers ?? []).map((t) => [t.id, t]));
  const rows = attempts.map((a) => {
    const t = byId.get(a.trackerId);
    const previousRefresh = previous.get(a.trackerId) ?? null;
    if (!t) {
      return {
        id: a.trackerId,
        refreshed: false,
        failure: "deleted",
        error: "The tracker was deleted while it was being refreshed.",
      };
    }
    if (a.ok) {
      return { refreshed: true, previousRefresh, ...trackerReading(ctx, t) };
    }
    return {
      id: t.id,
      name: t.name,
      initiativeKey: t.initiativeKey,
      refreshed: false,
      failure: a.failure,
      error: a.message,
      lastRefresh: t.snapshot?.fetchedAt ?? null,
      snapshotAgeDays: ageDays(t.snapshot?.fetchedAt, ctx.now),
    };
  });

  const done = attempts.filter((a) => a.ok).length;
  if (done === 0) {
    const lines = rows.map((r) => {
      const name = "initiativeKey" in r ? r.initiativeKey : r.id;
      const kept =
        "lastRefresh" in r && r.lastRefresh
          ? ` It keeps its snapshot from ${r.lastRefresh}.`
          : "lastRefresh" in r
            ? " It has never been refreshed."
            : "";
      return `${name} (${r.failure}): ${r.error}${kept}`;
    });
    const fix = attempts.some((a) => !a.ok && NEEDS_THE_USER.has(a.failure))
      ? " The user has to fix this in the Planner window (Tracking page → Connect Jira, or Settings once connected); this server cannot see or change the Jira connection."
      : "";
    throw new ToolError(
      `Could not refresh from Jira. ${lines.join(" ")}${fix}`,
    );
  }

  const keys = rows
    .filter((r) => r.refreshed && "initiativeKey" in r)
    .map((r) => (r as { initiativeKey: string }).initiativeKey);
  const notice =
    attempts.length === 1
      ? `Refreshed ${keys[0]} from Jira`
      : `Refreshed ${done} of ${attempts.length} trackers from Jira`;
  const result =
    attempts.length === 1
      ? { today: ctx.today, ...rows[0] }
      : {
          today: ctx.today,
          refreshed: done,
          failed: attempts.length - done,
          trackers: rows,
        };
  return { result, actions: [], notice };
}

export function getTracker(
  ctx: ToolContext,
  args: { tracker: string; include_samples?: boolean },
) {
  const tracker = findTracker(ctx.state, args.tracker);
  const project = projectOf(ctx.state, tracker);
  const snapshot = tracker.snapshot;
  const hours = tracker.hoursPerDay ?? DEFAULT_HOURS_PER_DAY;
  const rows = trackerIssues(ctx, tracker);
  const planEpicName = new Map(
    (project?.epics ?? []).map((e) => [e.id, e.name]),
  );
  return {
    id: tracker.id,
    name: tracker.name,
    initiative: {
      key: tracker.initiativeKey,
      link: issueLink(tracker.baseUrl, tracker.initiativeKey),
      ...(snapshot
        ? {
            summary: snapshot.initiative.summary,
            status: snapshot.initiative.status,
          }
        : {}),
    },
    project: project ? { id: project.id, name: project.name } : null,
    hoursPerDay: hours,
    deadlines: tracker.deadlines ?? null,
    viewTeams: tracker.viewTeams ?? [],
    teams: project ? trackerTeams(tracker, project, ctx.state.teams) : [],
    lastRefresh: snapshot?.fetchedAt ?? null,
    snapshotAgeDays: ageDays(snapshot?.fetchedAt, ctx.now),
    status: statusOf(ctx, tracker),
    issueCounts: countBy(rows),
    epics: (snapshot?.epics ?? []).map((e) => {
      const mapped = tracker.epicMap?.[e.key];
      return {
        key: e.key,
        link: issueLink(tracker.baseUrl, e.key),
        summary: e.summary,
        status: e.status,
        statusCategory: e.statusCategory,
        tracking: epicTracking(tracker, e.key),
        planEpic:
          mapped === undefined
            ? "unmapped"
            : mapped === null
              ? "not in plan"
              : { id: mapped, name: planEpicName.get(mapped) ?? "(missing)" },
        tasks: e.totals.all,
        done: e.totals.done,
        originalDays: round2(secondsToDays(e.totals.originalSec, hours)),
        spentDays: round2(secondsToDays(e.totals.spentSec, hours)),
        remainingDays: round2(secondsToDays(e.totals.remainingSec, hours)),
      };
    }),
    ...((args.include_samples ?? true)
      ? { samples: tracker.samples ?? [] }
      : {}),
  };
}

export function getTrackerIssues(
  ctx: ToolContext,
  args: { tracker: string; classification?: IssueClass | "all" },
) {
  const tracker = findTracker(ctx.state, args.tracker);
  const rows = trackerIssues(ctx, tracker);
  const filter = args.classification ?? "all";
  return {
    tracker: { id: tracker.id, name: tracker.name },
    lastRefresh: tracker.snapshot?.fetchedAt ?? null,
    counts: countBy(rows),
    issues:
      filter === "all" ? rows : rows.filter((r) => r.classification === filter),
  };
}

/**
 * The facts a postmortem needs: how the work in Jira compares with the plan
 * it was measured against, and how the buffer was spent over time.
 */
export function getTrackerScopeChanges(
  ctx: ToolContext,
  args: { tracker: string },
) {
  const tracker = findTracker(ctx.state, args.tracker);
  const project = projectOf(ctx.state, tracker);
  const snapshot = tracker.snapshot;
  const rows = trackerIssues(ctx, tracker);
  const counts = countBy(rows);
  const hours = tracker.hoursPerDay ?? DEFAULT_HOURS_PER_DAY;

  const added = rows.filter((r) => r.classification === "added_scope");
  const bySpec = new Map<
    string,
    { specialization: string; issues: number; days: number }
  >();
  for (const r of added) {
    const spec = r.specialization ?? "";
    const e = bySpec.get(spec) ?? { specialization: spec, issues: 0, days: 0 };
    e.issues++;
    e.days = round2(e.days + (r.originalEstimateDays ?? 0));
    bySpec.set(spec, e);
  }

  // Plan tasks no tracked Jira task claims: planned, never ticketed (or
  // ticketed under a name that matches nothing).
  const claimed = new Set(
    rows
      .filter((r) => r.classification === "matched" && r.planTask)
      .map((r) => r.planTask!.id),
  );
  const planTasks = (project?.epics ?? []).flatMap((e) =>
    e.tasks
      .filter((t) => !t.excluded)
      .map((t) => ({ epicName: e.name, task: t })),
  );
  const planTasksWithoutJira = planTasks
    .filter(({ task }) => !claimed.has(task.id))
    .map(({ epicName, task }) => ({
      taskId: task.id,
      name: task.name,
      epicName,
      specialization: task.specialization,
      estimateDays: task.estimateDays,
    }));

  const mapping = effectiveMapping(ctx, tracker, project);
  const estimateChanges =
    snapshot && project
      ? estimateUpdates(project, snapshot, mapping.taskMap, hours).map((u) => ({
          taskId: u.taskId,
          taskName: u.taskName,
          epicName: u.epicName,
          planDays: u.currentDays,
          jiraDays: u.jiraDays,
          deltaDays: round2(u.jiraDays - u.currentDays),
          skippedInPlan: u.currentExcluded,
          issues: u.issueKeys.map((key) => ({
            key,
            link: issueLink(tracker.baseUrl, key),
          })),
        }))
      : [];

  const epicRef = (key: string) => {
    const e = snapshot?.epics.find((x) => x.key === key);
    return {
      key,
      link: issueLink(tracker.baseUrl, key),
      summary: e?.summary ?? null,
    };
  };
  const samples = tracker.samples ?? [];

  return {
    tracker: {
      id: tracker.id,
      name: tracker.name,
      initiativeKey: tracker.initiativeKey,
      initiativeLink: issueLink(tracker.baseUrl, tracker.initiativeKey),
    },
    project: project ? { id: project.id, name: project.name } : null,
    lastRefresh: snapshot?.fetchedAt ?? null,
    note: "Jira snapshots carry no creation dates. 'Added scope' is Jira work that matches no task in the baseline plan, sized by its Jira estimate; 'unmapped' is such work whose specialization nobody picked, so it counts for nothing yet. Numbers are as of the last refresh.",
    counts: {
      planTasks: planTasks.length,
      planTasksMatched: claimed.size,
      planTasksWithoutJira: planTasksWithoutJira.length,
      jiraTasks: rows.length,
      ...counts,
    },
    addedScope: {
      totalDays: round2(
        added.reduce((s, r) => s + (r.originalEstimateDays ?? 0), 0),
      ),
      bySpecialization: [...bySpec.values()].sort((a, b) => b.days - a.days),
      issues: added,
    },
    unmapped: rows.filter((r) => r.classification === "unmapped"),
    planTasksWithoutJira,
    estimateChanges,
    epicsNotInPlan: Object.entries(tracker.epicMap ?? {})
      .filter(([, v]) => v === null)
      .map(([key]) => epicRef(key)),
    untrackedEpics: (tracker.untrackedEpics ?? []).map(epicRef),
    niceToHaveEpics: (tracker.niceToHaveEpics ?? []).map(epicRef),
    buffer: {
      samples: samples.length,
      first: samples[0] ?? null,
      last: samples[samples.length - 1] ?? null,
    },
    status: statusOf(ctx, tracker),
  };
}
