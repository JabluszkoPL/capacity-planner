import { useMemo, useState } from "react";
import {
  colorFor,
  epicProgress,
  type EpicProgress,
  type JiraSnapshot,
} from "@planner/core";
import { secondsToDays } from "@planner/jira";
import { Badge, EmptyState, Icon, Panel } from "../ui";
import { days } from "./StatusPanel";

interface EpicProgressPanelProps {
  snapshot: JiraSnapshot;
  baseUrl: string;
  hoursPerDay: number;
  untrackedEpics?: string[];
  niceToHaveEpics?: string[];
  /** Which team each task belongs to, from `jiraTaskTeams`. */
  taskTeams?: Map<string, { team: string }>;
  /** The teams the reading is narrowed to; null = all. */
  shownTeams?: string[] | null;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** A share as a whole percent, never 100 until it really is. */
function percent(ratio: number): number {
  const p = Math.round(ratio * 100);
  return p === 100 && ratio < 1 ? 99 : p;
}

export type EpicSort =
  "order" | "name" | "mostDone" | "leastDone" | "mostLeft" | "leastLeft";

export const EPIC_SORTS: { id: EpicSort; label: string }[] = [
  { id: "order", label: "Jira order" },
  { id: "name", label: "Name (A–Z)" },
  { id: "mostDone", label: "Most done first" },
  { id: "leastDone", label: "Least done first" },
  { id: "mostLeft", label: "Most work left" },
  { id: "leastLeft", label: "Least work left" },
];

const byName = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

/**
 * The rows in the chosen order. Work left is Jira's remaining estimate, then
 * tasks left for epics with no estimates. Ties keep Jira's order.
 */
export function sortEpicProgress(
  rows: EpicProgress[],
  sort: EpicSort,
): EpicProgress[] {
  const out = [...rows];
  const left = (a: EpicProgress, b: EpicProgress) =>
    a.remainingSec - b.remainingSec || a.left - b.left;
  switch (sort) {
    case "order":
      return out;
    case "name":
      return out.sort((a, b) => byName.compare(a.summary, b.summary));
    case "mostDone":
      return out.sort((a, b) => b.doneRatio - a.doneRatio);
    case "leastDone":
      return out.sort((a, b) => a.doneRatio - b.doneRatio);
    case "mostLeft":
      return out.sort((a, b) => left(b, a));
    case "leastLeft":
      return out.sort(left);
  }
}

/**
 * Every epic as a row of a timeline-like chart: its name, a bar filled by the
 * share of its tasks done (and, lighter, those in progress), and how much is
 * left. Read from the last snapshot only, so it needs no baseline plan.
 */
export function EpicProgressPanel({
  snapshot,
  baseUrl,
  hoursPerDay,
  untrackedEpics,
  niceToHaveEpics,
  taskTeams,
  shownTeams,
}: EpicProgressPanelProps) {
  const [hideFinished, setHideFinished] = useState(false);
  const [sort, setSort] = useState<EpicSort>("order");
  const rows = useMemo(
    () =>
      epicProgress(
        snapshot,
        { untrackedEpics, niceToHaveEpics },
        { owners: taskTeams, teams: shownTeams },
      ),
    [snapshot, untrackedEpics, niceToHaveEpics, taskTeams, shownTeams],
  );

  const finished = rows.filter((r) => r.finished).length;
  const tasksDone = rows.reduce((n, r) => n + r.done, 0);
  const tasksAll = rows.reduce((n, r) => n + r.all, 0);
  const shown = sortEpicProgress(
    hideFinished ? rows.filter((r) => !r.finished) : rows,
    sort,
  );

  return (
    <Panel
      className="epic-progress"
      aria-label="Epic progress"
      icon={<Icon name="layers" size={17} />}
      title="Epic progress"
      subtitle={
        rows.length > 0
          ? `${finished} of ${plural(rows.length, "epic")} done · ${tasksDone}/${tasksAll} tasks done`
          : undefined
      }
      actions={
        rows.length > 0 && (
          <>
            <label className="epics-sort">
              <span>Sort</span>
              <select
                value={sort}
                onChange={(e) => setSort(e.target.value as EpicSort)}
              >
                {EPIC_SORTS.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="epics-sort">
              <input
                type="checkbox"
                checked={hideFinished}
                onChange={(e) => setHideFinished(e.target.checked)}
              />
              <span>Hide done epics</span>
            </label>
          </>
        )
      }
    >
      {shown.length === 0 ? (
        <EmptyState
          title={rows.length === 0 ? "No epics" : "Every epic is done"}
          message={
            rows.length === 0
              ? "This initiative has no tracked epics in the last snapshot."
              : "Untick “Hide done epics” to see them."
          }
        />
      ) : (
        <>
          <ul className="epic-progress-list">
            {shown.map((row) => {
              const pct = percent(row.doneRatio);
              const inProgressPct =
                row.all > 0 ? (row.inProgress / row.all) * 100 : 0;
              const daysLeft = secondsToDays(row.remainingSec, hoursPerDay);
              return (
                <li
                  key={row.key}
                  className={
                    "epic-progress-row" + (row.finished ? " finished" : "")
                  }
                >
                  <div
                    className="epic-progress-label"
                    style={{ borderLeftColor: colorFor(row.summary) }}
                  >
                    <span className="epic-progress-name" title={row.summary}>
                      {row.summary}
                    </span>
                    <span className="epic-progress-key">
                      <a
                        href={`${baseUrl}/browse/${row.key}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {row.key}
                      </a>
                      {row.tracking === "niceToHave" && (
                        <Badge tone="info">Nice to have</Badge>
                      )}
                    </span>
                  </div>
                  <div
                    className="epic-progress-track"
                    role="progressbar"
                    aria-label={`${row.summary} progress`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct}
                    aria-valuetext={`${pct}% done, ${plural(row.left, "task")} left`}
                  >
                    <span
                      className="epic-progress-done"
                      style={{ width: `${row.doneRatio * 100}%` }}
                    />
                    <span
                      className="epic-progress-doing"
                      style={{ width: `${inProgressPct}%` }}
                    />
                  </div>
                  <div className="epic-progress-meta">
                    {row.finished ? (
                      <Badge
                        tone="success"
                        icon={<Icon name="check" size={12} />}
                      >
                        Done
                      </Badge>
                    ) : (
                      <strong className="epic-progress-pct">{pct}%</strong>
                    )}
                    <span className="muted">
                      {row.all === 0
                        ? "No tasks"
                        : row.finished
                          ? `${plural(row.all, "task")} done`
                          : `${row.left} of ${plural(row.all, "task")} left · ${days(daysLeft)}d`}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="epic-progress-legend" aria-hidden="true">
            <span>
              <i className="epic-progress-done" /> Done
            </span>
            <span>
              <i className="epic-progress-doing" /> In progress
            </span>
            <span>
              <i className="epic-progress-todo" /> To do
            </span>
          </div>
        </>
      )}
    </Panel>
  );
}
