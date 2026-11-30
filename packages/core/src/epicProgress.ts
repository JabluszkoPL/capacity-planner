import { epicTracking, teamKey } from "./tracking";
import type {
  EpicTracking,
  JiraIssue,
  JiraSnapshot,
  JiraStatusCategory,
  Tracker,
} from "./types";

/**
 * How far along one Jira epic is, read straight from the last snapshot.
 *
 * Progress is counted in tasks, not in days: a task is done when Jira says it
 * is in the `done` status category, exactly as `JiraEpicTotals.done` counts
 * it. Days left are Jira's own remaining estimates, summed the same way the
 * snapshot totals sum them (done work has none, a missing remaining estimate
 * falls back to the original one). Nothing here compares against the plan;
 * the status panel does that.
 */
export interface EpicProgress {
  key: string;
  summary: string;
  /** The epic's own Jira status, e.g. "In Progress". */
  status: string;
  statusCategory: JiraStatusCategory;
  /** "tracked" or "niceToHave"; another team's epics are left out. */
  tracking: Exclude<EpicTracking, "untracked">;
  /** Tasks in the `done` status category. */
  done: number;
  /** Tasks in the `indeterminate` category: started, not finished. */
  inProgress: number;
  /** Tasks not started. */
  toDo: number;
  /** Every task counted. */
  all: number;
  /** Tasks not done yet: `inProgress + toDo`. */
  left: number;
  /** Share of tasks done, 0 to 1. 0 for an epic with no tasks. */
  doneRatio: number;
  /** Jira's remaining estimate over the tasks not done, in seconds. */
  remainingSec: number;
  /**
   * Every task is done, or the epic has no tasks and Jira closed it.
   * An empty epic Jira still has open is not done: its work isn't broken
   * down yet.
   */
  finished: boolean;
}

export interface EpicProgressOptions {
  /**
   * Which team each task belongs to, from `jiraTaskTeams`. Only read when
   * `teams` narrows the view.
   */
  owners?: Map<string, { team: string }>;
  /**
   * Show only these teams' tasks, as `selectedTeams` returns them. A task no
   * team claims stays in, as it does in the task table. Null or empty = all.
   */
  teams?: string[] | null;
}

/**
 * One row per epic of the snapshot, in Jira's order, leaving out the epics
 * set to not be tracked (another team's work). When the view is narrowed to
 * some teams, an epic left with no tasks of theirs is dropped too.
 */
export function epicProgress(
  snapshot: JiraSnapshot,
  tracker: Pick<Tracker, "untrackedEpics" | "niceToHaveEpics">,
  options: EpicProgressOptions = {},
): EpicProgress[] {
  const wanted =
    options.teams && options.teams.length > 0
      ? new Set(options.teams.map(teamKey))
      : null;
  const keep = (issue: JiraIssue) => {
    if (!wanted) return true;
    const owner = options.owners?.get(issue.key);
    return !owner || wanted.has(teamKey(owner.team));
  };

  const out: EpicProgress[] = [];
  for (const epic of snapshot.epics ?? []) {
    const tracking = epicTracking(tracker, epic.key);
    if (tracking === "untracked") continue;
    const children = (epic.children ?? []).filter(keep);
    if (wanted && children.length === 0 && (epic.children ?? []).length > 0) {
      continue;
    }

    let done = 0;
    let inProgress = 0;
    let remainingSec = 0;
    for (const child of children) {
      if (child.statusCategory === "done") {
        done += 1;
        continue;
      }
      if (child.statusCategory === "indeterminate") inProgress += 1;
      remainingSec +=
        child.remainingEstimateSec ?? child.originalEstimateSec ?? 0;
    }
    const all = children.length;
    const left = all - done;
    out.push({
      key: epic.key,
      summary: epic.summary,
      status: epic.status,
      statusCategory: epic.statusCategory,
      tracking,
      done,
      inProgress,
      toDo: left - inProgress,
      all,
      left,
      doneRatio: all > 0 ? done / all : 0,
      remainingSec,
      finished: all > 0 ? left === 0 : epic.statusCategory === "done",
    });
  }
  return out;
}
