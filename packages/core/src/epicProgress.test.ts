import { describe, expect, it } from "vitest";
import { epicProgress } from "./epicProgress";
import type {
  JiraEpic,
  JiraIssue,
  JiraSnapshot,
  JiraStatusCategory,
} from "./types";

const H = 3600;

function task(
  key: string,
  statusCategory: JiraStatusCategory,
  extra: Partial<JiraIssue> = {},
): JiraIssue {
  return {
    key,
    summary: key,
    issueType: "Task",
    status: statusCategory,
    statusCategory,
    updated: "2026-11-01T00:00:00.000Z",
    ...extra,
  };
}

function epic(
  key: string,
  children: JiraIssue[],
  statusCategory: JiraStatusCategory = "indeterminate",
): JiraEpic {
  return {
    ...task(key, statusCategory, { issueType: "Epic", summary: `Epic ${key}` }),
    children,
    totals: { originalSec: 0, spentSec: 0, remainingSec: 0, done: 0, all: 0 },
  };
}

function snapshot(epics: JiraEpic[]): JiraSnapshot {
  return {
    fetchedAt: "2026-11-30T09:00:00.000Z",
    initiative: task("INI-1", "indeterminate", { issueType: "Initiative" }),
    epics,
    fieldIds: {},
  };
}

describe("epicProgress", () => {
  it("counts done, in-progress and to-do tasks and the days left", () => {
    const [row] = epicProgress(
      snapshot([
        epic("E-1", [
          task("T-1", "done", { remainingEstimateSec: 8 * H }),
          task("T-2", "indeterminate", { remainingEstimateSec: 4 * H }),
          task("T-3", "new", { originalEstimateSec: 16 * H }),
          task("T-4", "done"),
        ]),
      ]),
      {},
    );
    expect(row).toMatchObject({
      key: "E-1",
      summary: "Epic E-1",
      tracking: "tracked",
      done: 2,
      inProgress: 1,
      toDo: 1,
      all: 4,
      left: 2,
      doneRatio: 0.5,
      // Done work has no remaining; a missing remaining falls back to original.
      remainingSec: 20 * H,
      finished: false,
    });
  });

  it("calls an epic done when every task is done", () => {
    const [row] = epicProgress(
      snapshot([epic("E-1", [task("T-1", "done"), task("T-2", "done")])]),
      {},
    );
    expect(row!.finished).toBe(true);
    expect(row!.doneRatio).toBe(1);
  });

  it("calls an empty epic done only when Jira closed it", () => {
    const rows = epicProgress(
      snapshot([epic("E-1", [], "done"), epic("E-2", [], "new")]),
      {},
    );
    expect(rows.map((r) => [r.key, r.finished, r.doneRatio])).toEqual([
      ["E-1", true, 0],
      ["E-2", false, 0],
    ]);
  });

  it("leaves out another team's epics and marks nice-to-have ones", () => {
    const rows = epicProgress(
      snapshot([
        epic("E-1", [task("T-1", "new")]),
        epic("E-2", [task("T-2", "new")]),
        epic("E-3", [task("T-3", "new")]),
      ]),
      { untrackedEpics: ["E-2"], niceToHaveEpics: ["E-3"] },
    );
    expect(rows.map((r) => [r.key, r.tracking])).toEqual([
      ["E-1", "tracked"],
      ["E-3", "niceToHave"],
    ]);
  });

  it("counts only the chosen teams' tasks, keeping tasks no team claims", () => {
    const owners = new Map([
      ["T-1", { team: "Stars" }],
      ["T-2", { team: "Moons" }],
      ["T-4", { team: "Moons" }],
    ]);
    const rows = epicProgress(
      snapshot([
        epic("E-1", [
          task("T-1", "done"),
          task("T-2", "new"),
          task("T-3", "new"),
        ]),
        epic("E-2", [task("T-4", "new")]),
      ]),
      {},
      { owners, teams: ["stars"] },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: "E-1", done: 1, all: 2, left: 1 });
  });
});
