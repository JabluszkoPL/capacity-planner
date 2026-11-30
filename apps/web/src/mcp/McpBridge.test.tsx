import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { AppStoreProvider, useAppStore } from "@planner/client-runtime";
import type { AppState } from "@planner/core";
import type { JiraRequest, JiraResponse, JiraTransport } from "@planner/jira";
import { ToastProvider, ToastHost } from "../components/ui/Toast";
import { McpBridge, redactCredentials } from "./McpBridge";
import type { McpCallReply, PlannerMcpBridge } from "../lib/hostBridge";
import { EMPTY_SETTINGS, JIRA_SETTINGS_KEY } from "../lib/jiraSettings";

type Handler = (
  name: string,
  args: unknown,
  allowWrites: boolean,
) => Promise<McpCallReply>;

const STATE: AppState = {
  teams: [
    {
      id: "team-1",
      name: "Core",
      members: [{ id: "m-1", name: "Alice Kim", specialization: "Frontend" }],
      offDays: {},
    },
  ],
  projects: [
    {
      id: "p-1",
      name: "Apollo",
      startDate: "2026-01-05",
      planViewMode: "person",
      plan: null,
      epics: [
        {
          id: "e-1",
          name: "Login",
          tasks: [
            {
              id: "t-1",
              name: "UI",
              estimateDays: 2,
              specialization: "Frontend",
              excluded: false,
            },
          ],
        },
      ],
    },
  ],
  trackers: [
    {
      id: "tr-1",
      name: "Apollo in Jira",
      initiativeUrl: "https://acme.atlassian.net/browse/ACME-1",
      initiativeKey: "ACME-1",
      baseUrl: "https://acme.atlassian.net",
      snapshot: {
        fetchedAt: "2026-01-02T09:00:00.000Z",
        initiative: {
          key: "ACME-1",
          summary: "Apollo",
          issueType: "Initiative",
          status: "In Progress",
          statusCategory: "indeterminate",
          updated: "2026-01-02T09:00:00.000Z",
        },
        epics: [],
        fieldIds: {},
      },
    },
  ],
};

const SITE = "https://acme.atlassian.net";
const CREDENTIALS = {
  baseUrl: SITE,
  email: "me@example.com",
  apiToken: "SECRET-JIRA-TOKEN",
};

function jiraIssue(key: string, type: string, extra = {}) {
  return {
    key,
    id: key,
    fields: {
      summary: `${type} ${key}`,
      issuetype: { name: type },
      status: { name: "In Progress", statusCategory: { key: "indeterminate" } },
      updated: "2026-01-12T09:00:00.000Z",
      ...extra,
    },
  };
}

/** A Jira with one initiative, one epic and one story; or one that says no. */
function fakeJira(failWith?: number) {
  const requests: JiraRequest[] = [];
  const transport: JiraTransport = {
    canWrite: false,
    async request(req): Promise<JiraResponse> {
      requests.push(req);
      if (failWith) return { status: failWith, body: { errorMessages: [] } };
      if (req.path.startsWith("/rest/api/3/field")) {
        return { status: 200, body: [] };
      }
      if (req.path.startsWith("/rest/api/3/issue/ACME-1")) {
        return { status: 200, body: jiraIssue("ACME-1", "Initiative") };
      }
      if (req.path.startsWith("/rest/api/3/search/jql")) {
        const jql = String((req.body as { jql?: string } | undefined)?.jql);
        if (jql.includes("parent = ACME-1")) {
          return {
            status: 200,
            body: { issues: [jiraIssue("ACME-10", "Epic")] },
          };
        }
        if (jql.includes("ACME-10")) {
          return {
            status: 200,
            body: {
              issues: [
                jiraIssue("ACME-11", "Story", { parent: { key: "ACME-10" } }),
              ],
            },
          };
        }
        return { status: 200, body: { issues: [] } };
      }
      return { status: 404, body: {} };
    },
  };
  return { transport, requests };
}

function installHost() {
  let handler: Handler | null = null;
  let served = 0;
  const mcp: PlannerMcpBridge = {
    state: async () => {
      throw new Error("unused");
    },
    update: async () => {
      throw new Error("unused");
    },
    regenerateToken: async () => {
      throw new Error("unused");
    },
    onChange: () => () => {},
    serve: (h) => {
      handler = h;
      served++;
      return () => {
        handler = null;
      };
    },
  };
  window.planner = {
    db: {} as never,
    syncUrl: null,
    platform: "darwin",
    version: "38",
    mcp,
  };
  return {
    call: (name: string, args: unknown = {}, allowWrites = false) => {
      if (!handler) throw new Error("the bridge is not serving");
      return handler(name, args, allowWrites);
    },
    served: () => served,
  };
}

/** Shows what the store and router hold, for assertions. */
function Probe() {
  const { state } = useAppStore();
  const location = useLocation();
  const alice = state.teams[0]?.offDays["m-1"] ?? [];
  return (
    <div>
      <p data-testid="path">{location.pathname}</p>
      <p data-testid="off">{alice.join(",")}</p>
      <p data-testid="plan">
        {state.projects[0]?.plan
          ? `${state.projects[0].plan.assignments.length} assignments`
          : "no plan"}
      </p>
    </div>
  );
}

function renderApp(jira?: JiraTransport) {
  return render(
    <ToastProvider>
      <AppStoreProvider initial={STATE}>
        <MemoryRouter initialEntries={["/"]}>
          <McpBridge jiraTransport={jira} />
          <Routes>
            <Route path="*" element={<Probe />} />
          </Routes>
        </MemoryRouter>
        <ToastHost />
      </AppStoreProvider>
    </ToastProvider>,
  );
}

// Calls arrive from the main process, outside React, and the bridge waits for
// React to commit each change before replying. act() would hold that commit
// back until the call returned, so these tests let React schedule as it does
// in the app.
const ACT = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
let actBefore: boolean | undefined;
beforeAll(() => {
  actBefore = ACT.IS_REACT_ACT_ENVIRONMENT;
  ACT.IS_REACT_ACT_ENVIRONMENT = false;
});
afterAll(() => {
  ACT.IS_REACT_ACT_ENVIRONMENT = actBefore;
});

afterEach(() => {
  delete window.planner;
  localStorage.clear();
});

describe("McpBridge", () => {
  it("does nothing in a browser tab", () => {
    renderApp();
    expect(screen.getByTestId("path")).toHaveTextContent("/");
  });

  it("answers reads from the live store", async () => {
    const host = installHost();
    renderApp();
    const reply = await host.call("list_projects");
    expect(reply).toMatchObject({
      result: { projects: [expect.objectContaining({ name: "Apollo" })] },
    });
  });

  it("applies writes through the store, then replies with the new state", async () => {
    const host = installHost();
    renderApp();
    const started = Date.now();
    const reply = await host.call(
      "set_member_off_days",
      { member: "Alice Kim", add: ["2026-01-08..2026-01-09"] },
      true,
    );
    // Replied once the store took the change, not after the fallback wait.
    expect(Date.now() - started).toBeLessThan(1000);
    expect(reply).toMatchObject({
      result: { offDays: ["2026-01-08", "2026-01-09"] },
    });
    expect(screen.getByTestId("off")).toHaveTextContent(
      "2026-01-08,2026-01-09",
    );
    expect(
      await screen.findByText(/AI assistant: Updated days off for Alice Kim/),
    ).toBeInTheDocument();

    // The next call reads what the last one wrote.
    await host.call("run_plan", { project: "Apollo" }, true);
    expect(screen.getByTestId("plan")).toHaveTextContent("1 assignments");
    await waitFor(() =>
      expect(screen.getByTestId("path")).toHaveTextContent("/project/p-1"),
    );
  });

  it("refuses writes when the main process says changes are off", async () => {
    const host = installHost();
    renderApp();
    const reply = await host.call(
      "set_member_off_days",
      { member: "Alice Kim", add: ["2026-01-08"] },
      false,
    );
    expect(reply).toEqual({
      error: expect.stringContaining("Changes are turned off"),
    });
    expect(screen.getByTestId("off")).toHaveTextContent("");
  });

  it("navigates the window for view tools", async () => {
    const host = installHost();
    renderApp();
    await host.call("open_page", { page: "tracking" });
    await waitFor(() =>
      expect(screen.getByTestId("path")).toHaveTextContent("/tracking"),
    );
    expect(await host.call("get_current_view")).toMatchObject({
      result: { page: "tracking" },
    });
  });

  it("passes a tool's own error back as text", async () => {
    const host = installHost();
    renderApp();
    expect(await host.call("get_project", { project: "Zeus" })).toEqual({
      error: 'No project matches "Zeus". Known: "Apollo".',
    });
  });

  it("never lets Jira credentials into a reply", async () => {
    localStorage.setItem(
      JIRA_SETTINGS_KEY,
      JSON.stringify({
        baseUrl: "https://acme.atlassian.net",
        email: "me@example.com",
        apiToken: "SECRET-JIRA-TOKEN",
      }),
    );
    const host = installHost();
    renderApp();
    const replies = await Promise.all(
      ["list_projects", "list_teams", "list_trackers", "get_current_view"].map(
        (name) => host.call(name),
      ),
    );
    const text = JSON.stringify(replies);
    expect(text).not.toContain("SECRET-JIRA-TOKEN");
    expect(text).not.toContain("me@example.com");
    expect(host.served()).toBeGreaterThan(0);
  });

  it("refreshes a tracker through the window's own Jira connection, with changes off", async () => {
    localStorage.setItem(JIRA_SETTINGS_KEY, JSON.stringify(CREDENTIALS));
    const jira = fakeJira();
    const host = installHost();
    renderApp(jira.transport);
    const reply = await host.call("refresh_tracker", { tracker: "ACME-1" });
    // Names resolve as everywhere else: ids or names, not initiative keys.
    expect(reply).toEqual({ error: expect.stringContaining("No tracker") });

    const started = Date.now();
    const ok = (await host.call(
      "refresh_tracker",
      { tracker: "Apollo in Jira" },
      false,
    )) as { result: Record<string, unknown> };
    expect(ok).toMatchObject({
      result: {
        refreshed: true,
        id: "tr-1",
        previousRefresh: "2026-01-02T09:00:00.000Z",
      },
    });
    const lastRefresh = ok.result.lastRefresh as string;
    expect(Date.parse(lastRefresh)).toBeGreaterThanOrEqual(started - 1000);
    // The credentials went to Jira, and nowhere else.
    expect(jira.requests[0].auth).toMatch(/^Basic /);
    // Reads only: GETs, and the POST that JQL search uses.
    for (const req of jira.requests) {
      expect(
        req.method === "GET" ||
          (req.method === "POST" && req.path === "/rest/api/3/search/jql"),
        `${req.method} ${req.path}`,
      ).toBe(true);
    }
    expect(JSON.stringify(ok)).not.toContain("SECRET-JIRA-TOKEN");
    expect(JSON.stringify(ok)).not.toContain("me@example.com");

    // The store took it: the next call reads the new snapshot.
    const list = (await host.call("list_trackers")) as {
      result: { trackers: { lastRefresh: string }[] };
    };
    expect(list.result.trackers[0].lastRefresh).toBe(lastRefresh);
    expect(
      await screen.findByText(/AI assistant: Refreshed ACME-1 from Jira/),
    ).toBeInTheDocument();
  });

  it("says Jira is not connected, without asking Jira", async () => {
    const jira = fakeJira();
    const host = installHost();
    renderApp(jira.transport);
    const reply = await host.call("refresh_tracker", { all: true });
    expect(reply).toEqual({
      error: expect.stringContaining("Connect Jira first"),
    });
    expect((reply as { error: string }).error).toContain(
      "It keeps its snapshot from 2026-01-02T09:00:00.000Z",
    );
    expect(jira.requests).toHaveLength(0);
  });

  it("says when Jira rejects the token, and keeps the old snapshot", async () => {
    localStorage.setItem(JIRA_SETTINGS_KEY, JSON.stringify(CREDENTIALS));
    const host = installHost();
    renderApp(fakeJira(401).transport);
    const reply = (await host.call("refresh_tracker", {
      tracker: "tr-1",
    })) as { error: string };
    expect(reply.error).toContain("Jira rejected your email and token");
    expect(reply.error).toContain("(auth)");
    expect(reply.error).toContain("The user has to fix this");
    expect(reply.error).not.toContain("SECRET-JIRA-TOKEN");
    const list = (await host.call("list_trackers")) as {
      result: { trackers: { lastRefresh: string }[] };
    };
    expect(list.result.trackers[0].lastRefresh).toBe(
      "2026-01-02T09:00:00.000Z",
    );
    expect(
      await screen.findByText(/AI assistant could not refresh ACME-1/),
    ).toBeInTheDocument();
  });

  it("scrubs credentials from any message bound for a client", () => {
    const s = { ...EMPTY_SETTINGS, ...CREDENTIALS };
    expect(
      redactCredentials(
        "token SECRET-JIRA-TOKEN for me@example.com, header Basic bWVAZXhhbXBsZS5jb206U0VDUkVULUpJUkEtVE9LRU4=",
        s,
      ),
    ).toBe("token [redacted] for [redacted], header Basic [redacted]");
    expect(redactCredentials("nothing here", EMPTY_SETTINGS)).toBe(
      "nothing here",
    );
  });
});
