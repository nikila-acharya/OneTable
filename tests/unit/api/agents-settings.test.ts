/**
 * R3 slice C2 — /api/agents/settings as a thin, honest HTTP surface over the
 * settings service: auth first, validation codes straight to 400/404, and the
 * GET tool list built from the DEMOTABLE set (the page can only ever see the
 * manifest-A names). The service itself is unit-tested (validation) and
 * live-tested (r3c2-ag06.test.ts); here we pin only the route wiring.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ householdId: null as string | null }));
const svc = vi.hoisted(() => ({
  loadAgentSettings: vi.fn(),
  updateAgentSettings: vi.fn(),
}));

class FakeSettingsError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AgentSettingsError";
  }
}

vi.mock("@/lib/auth", () => {
  class AuthenticationError extends Error {
    readonly status = 401;
  }
  return {
    AuthenticationError,
    requireUser: async () => {
      if (!auth.householdId) throw new AuthenticationError("not signed in");
      return { userId: "u", email: "x@x.invalid", householdId: auth.householdId };
    },
  };
});

vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));

vi.mock("@/lib/agents/settings", async () => {
  const manifest = await import("../../../agent/tools/manifest");
  const DEMOTABLE = (Object.keys(manifest.TOOL_MANIFEST) as string[])
    .filter((n) => manifest.TOOL_MANIFEST[n as keyof typeof manifest.TOOL_MANIFEST] === "A")
    .sort();
  return {
    AgentSettingsError: FakeSettingsError,
    DEMOTABLE_TOOLS: DEMOTABLE,
    loadAgentSettings: svc.loadAgentSettings,
    updateAgentSettings: svc.updateAgentSettings,
  };
});

const route = () => import("@/app/api/agents/settings/route");

const view = {
  agentPaused: false,
  askFirstTools: ["draft_plan"],
  weeklyRunWeekday: 3,
  weeklyRunHour: 7,
  quietStartMinute: 1260,
  quietEndMinute: 420,
  nudgeCapPerDay: 2,
  exists: true,
};

beforeEach(() => {
  auth.householdId = "hh-1";
  vi.clearAllMocks();
  svc.loadAgentSettings.mockResolvedValue(view);
  svc.updateAgentSettings.mockResolvedValue(view);
});

describe("GET /api/agents/settings", () => {
  it("401 without a session", async () => {
    auth.householdId = null;
    const res = await (await route()).GET();
    expect(res.status).toBe(401);
  });

  it("lists exactly the manifest-A tools with their effective level", async () => {
    const res = await (await route()).GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      agentPaused: boolean;
      weeklyRunWeekday: number;
      weeklyRunHour: number;
      tools: { name: string; level: string }[];
    };
    expect(body.agentPaused).toBe(false);
    expect(body.weeklyRunWeekday).toBe(3);
    expect(body.weeklyRunHour).toBe(7);
    expect(body.tools.find((t) => t.name === "draft_plan")?.level).toBe("P");
    expect(body.tools.find((t) => t.name === "write_memory")?.level).toBe("A");
    // promotions/X can never appear in the offered list at all
    expect(body.tools.some((t) => t.name === "accept_plan" || t.name === "delete_data")).toBe(false);
    expect(body.tools.length).toBeGreaterThanOrEqual(10);
  });
});

describe("PATCH /api/agents/settings", () => {
  const patch = async (body: unknown) => {
    const res = await (await route()).PATCH(
      new Request("http://t/api/agents/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return res;
  };

  it("401 without a session; 400 on invalid json or an empty patch", async () => {
    auth.householdId = null;
    expect((await patch({ agentPaused: true })).status).toBe(401);
    auth.householdId = "hh-1";
    const bad = await (await route()).PATCH(
      new Request("http://t/api/agents/settings", { method: "PATCH", body: "not json{" }),
    );
    expect(bad.status).toBe(400);
    expect((await patch({})).status).toBe(400);
    // unknown keys are stripped — a body carrying ONLY junk is an empty patch
    expect((await patch({ anythingElse: 1 })).status).toBe(400);
  });

  it("a valid partial reaches the service and the fresh view comes back", async () => {
    const res = await patch({ askFirstTools: ["import_recipe_url"], weeklyRunWeekday: 5 });
    expect(res.status).toBe(200);
    expect(svc.updateAgentSettings).toHaveBeenCalledWith(expect.anything(), "hh-1", {
      askFirstTools: ["import_recipe_url"],
      weeklyRunWeekday: 5,
    });
    const body = (await res.json()) as { levels: Record<string, string>; askFirstTools: string[] };
    expect(body.askFirstTools).toEqual(["draft_plan"]);
    expect(body.levels.import_recipe_url).toBe("A"); // reflects the fresh view (mock unchanged)
  });

  it("maps service validation codes to 400 and the missing household to 404", async () => {
    svc.updateAgentSettings.mockRejectedValueOnce(new FakeSettingsError("invalid_askFirstTools"));
    const bad = await patch({ askFirstTools: ["delete_data"] });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("invalid_askFirstTools");

    svc.loadAgentSettings.mockRejectedValueOnce(new FakeSettingsError("household_not_found"));
    const gone = await (await route()).GET();
    expect(gone.status).toBe(404);
  });
});
