/**
 * POST /api/approvals/[id]/apply — execute an ALREADY-APPROVED proposal
 * (WP-6.1 reflow; R1 adds registry proposals like accept_plan). The decision
 * route (POST /api/approvals/[id]) deliberately only stores approve/decline;
 * this route is the agent-side "apply" seam. Reflow drafts write through
 * src/lib/tracking/outcome.ts (A-level, undoable, refuses double-apply);
 * registry proposals replay through the ToolRegistry under the approval's
 * bound payload hash (src/lib/agents/team.ts). Household scoping comes from
 * the approval row.
 * Statuses: 200 {tool, ...result} / {actionId, changed}; 401; 404 no such (or
 * foreign) proposal; 409 not approved / already applied / nothing left to apply.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { applyReflowDraft, OutcomeError } from "@/lib/tracking/outcome";
import { applyApprovedProposal, TeamError } from "@/lib/agents/team";
import { serverError } from "../../../../../lib/api/errors";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { householdId } = await requireUser();
    const { id } = await ctx.params;
    if (!UUID.test(id)) return NextResponse.json({ error: "not_found" }, { status: 404 });
    try {
      const res = await applyApprovedProposal(getDb(), householdId, id);
      return NextResponse.json(res);
    } catch (e) {
      // Not a registry tool: reflow keeps its dedicated service path; every
      // other tool's 404/409 then comes from that path's own checks.
      if (e instanceof TeamError && e.code === "apply_not_supported") {
        const res = await applyReflowDraft(getDb(), householdId, id);
        return NextResponse.json(res);
      }
      if (e instanceof TeamError) {
        const status = e.code === "not_found" ? 404 : 409;
        return NextResponse.json({ error: e.code, message: e.message }, { status });
      }
      throw e;
    }
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof OutcomeError) {
      const status = e.code === "not_found" ? 404 : 409;
      return NextResponse.json({ error: e.code, message: e.message }, { status });
    }
    return serverError("api/approvals/apply", e);
  }
}
