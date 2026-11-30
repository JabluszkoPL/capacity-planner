import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type {
  JiraEpic,
  JiraIssue,
  JiraSnapshot,
  JiraStatusCategory,
} from "@planner/core";
import type { EpicProgress } from "@planner/core";
import {
  EpicProgressPanel,
  sortEpicProgress,
  type EpicSort,
} from "./EpicProgressPanel";

function task(
  key: string,
  statusCategory: JiraStatusCategory,
  remainingEstimateSec?: number,
): JiraIssue {
  return {
    key,
    summary: key,
    issueType: "Task",
    status: statusCategory,
    statusCategory,
    remainingEstimateSec,
    updated: "2026-11-01T00:00:00.000Z",
  };
}

function epic(key: string, summary: string, children: JiraIssue[]): JiraEpic {
  return {
    ...task(key, "indeterminate"),
    issueType: "Epic",
    summary,
    children,
    totals: { originalSec: 0, spentSec: 0, remainingSec: 0, done: 0, all: 0 },
  };
}

const snapshot: JiraSnapshot = {
  fetchedAt: "2026-11-30T09:00:00.000Z",
  initiative: task("INI-1", "indeterminate"),
  fieldIds: {},
  epics: [
    epic("E-1", "Login", [
      task("T-1", "done"),
      task("T-2", "indeterminate", 8 * 3600),
      task("T-3", "new", 4 * 3600),
      task("T-4", "done"),
    ]),
    epic("E-2", "Payments", [task("T-5", "done"), task("T-6", "done")]),
  ],
};

function renderPanel() {
  return render(
    <EpicProgressPanel
      snapshot={snapshot}
      baseUrl="https://acme.atlassian.net"
      hoursPerDay={8}
    />,
  );
}

describe("EpicProgressPanel", () => {
  it("shows each epic's name, share done and what is left", () => {
    renderPanel();
    const panel = screen.getByRole("region", { name: "Epic progress" });
    expect(panel).toHaveTextContent("1 of 2 epics done · 4/6 tasks done");

    const login = screen.getByRole("progressbar", { name: "Login progress" });
    expect(login).toHaveAttribute("aria-valuenow", "50");
    const row = login.closest("li")!;
    expect(row).toHaveTextContent("50%");
    expect(row).toHaveTextContent("2 of 4 tasks left · 1.5d");
    expect(within(row).getByRole("link", { name: "E-1" })).toHaveAttribute(
      "href",
      "https://acme.atlassian.net/browse/E-1",
    );

    const payments = screen
      .getByRole("progressbar", { name: "Payments progress" })
      .closest("li")!;
    expect(payments).toHaveTextContent("Done");
    expect(payments).toHaveTextContent("2 tasks done");
  });

  it("hides done epics on request", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("checkbox", { name: "Hide done epics" }));
    expect(screen.queryByText("Payments")).not.toBeInTheDocument();
    expect(screen.getByText("Login")).toBeInTheDocument();
  });
});

function row(
  key: string,
  summary: string,
  doneRatio: number,
  remainingSec: number,
  left = 0,
): EpicProgress {
  return {
    key,
    summary,
    status: "In Progress",
    statusCategory: "indeterminate",
    tracking: "tracked",
    done: 0,
    inProgress: 0,
    toDo: left,
    all: left,
    left,
    doneRatio,
    remainingSec,
    finished: false,
  };
}

describe("sortEpicProgress", () => {
  const rows = [
    row("E-1", "epic 10", 0.5, 8),
    row("E-2", "Epic 2", 0.9, 2),
    row("E-3", "alpha", 0.1, 20),
    // No estimates: tasks left decide among equal remaining.
    row("E-4", "Beta", 0.5, 0, 3),
    row("E-5", "gamma", 0.2, 0, 1),
  ];
  const keys = (sort: EpicSort) =>
    sortEpicProgress(rows, sort).map((r) => r.key);

  it("keeps Jira's order by default", () => {
    expect(keys("order")).toEqual(["E-1", "E-2", "E-3", "E-4", "E-5"]);
  });

  it("sorts names naturally, ignoring case", () => {
    expect(keys("name")).toEqual(["E-3", "E-4", "E-2", "E-1", "E-5"]);
  });

  it("sorts by share done, ties in Jira order", () => {
    expect(keys("mostDone")).toEqual(["E-2", "E-1", "E-4", "E-5", "E-3"]);
    expect(keys("leastDone")).toEqual(["E-3", "E-5", "E-1", "E-4", "E-2"]);
  });

  it("sorts by work left, then by tasks left", () => {
    expect(keys("mostLeft")).toEqual(["E-3", "E-1", "E-2", "E-4", "E-5"]);
    expect(keys("leastLeft")).toEqual(["E-5", "E-4", "E-2", "E-1", "E-3"]);
  });

  it("does not change the rows it was given", () => {
    sortEpicProgress(rows, "name");
    expect(rows[0]!.key).toBe("E-1");
  });
});

describe("EpicProgressPanel sorting", () => {
  it("reorders the epics from the Sort menu", () => {
    renderPanel();
    const names = () =>
      screen
        .getAllByRole("progressbar")
        .map((bar) => bar.getAttribute("aria-label"));
    expect(names()).toEqual(["Login progress", "Payments progress"]);
    fireEvent.change(screen.getByRole("combobox", { name: "Sort" }), {
      target: { value: "mostDone" },
    });
    expect(names()).toEqual(["Payments progress", "Login progress"]);
  });
});
