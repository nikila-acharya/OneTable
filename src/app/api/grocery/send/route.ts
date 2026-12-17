/**
 * POST /api/grocery/send — raise the IC01 Instacart HANDOFF approval card
 * (WP-5.3, mock behind FEATURE_INSTACART). This route creates NOTHING that
 * touches Instacart and no link: it replays the registry's own two-phase P
 * flow (the same ToolRegistry chat uses), which writes the pending approval
 * row for {listId, version}. The User approves in the Inbox; applyApprovedProposal
 * then runs the handler, which RE-checks the flag and the exact list version
 * and stores the mock link (PRD 5.5 ACs: flag off -> no network call, ever —
 * the mock is a locally built string; and no run without an approval record
 * bound to that list version).
 *
 * Status codes: 202 {approvalId} card raised; 401; 404 list not of this
 * household; 409 no grocery list yet; 501 feature flag off.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { agentRun } from "../../../../../db/schema";
import { buildTeamRegistry } from "@/lib/agents/team";
import { instacartEnabled, latestListForHousehold, resolveHouseholdList } from "@/lib/grocery/instacart";
import { GroceryError } from "@/lib/grocery/service";
import { serverError } from "../../../../lib/api/errors";

export async function POST(req: Request) {
  try {
    const { householdId } = await requireUser();
    if (!instacartEnabled()) {
      return NextResponse.json(
        { error: "instacart_disabled", message: "The Instacart handoff is not enabled on this deployment (mock-only until the owner approves a real key)." },
        { status: 501 },
      );
    }
    let listId: string | undefined;
    try {
      const body = (await req.json()) as { listId?: string };
      listId = typeof body?.listId === "string" ? body.listId : undefined;
    } catch {
      /* empty body: the newest list is the default */
    }
    const db = getDb();
    const target = listId
      ? await resolveHouseholdList(db, householdId, listId)
      : await latestListForHousehold(db, householdId);
    if (!target) {
      return NextResponse.json(
        { error: "no_grocery_list", message: "Draft the grocery list first — there is nothing to send yet." },
        { status: 409 },
      );
    }
    // The action trail (agent_run -> agent_action) needs a run row; this is a
    // USER-initiated registry call, recorded like draftGroceryList does.
    const [run] = await db
      .insert(agentRun)
      .values({ householdId, agent: "grocery", mode: "chat", triggerRef: "send_to_instacart", status: "completed", endedAt: new Date() })
      .returning({ id: agentRun.id });
    const registry = buildTeamRegistry(db);
    const outcome = await registry.call(
      "grocery",
      "send_to_instacart",
      { listId: target.listId, version: target.version },
      { runId: run!.id, householdId },
    );
    if (!outcome.ok) {
      return NextResponse.json({ error: outcome.error }, { status: 409 });
    }
    if (outcome.outcome === "approval_requested") {
      return NextResponse.json(
        { approvalId: outcome.approvalId, listId: target.listId, version: target.version },
        { status: 202 },
      );
    }
    // executed without an approval id cannot happen for a P tool; report the
    // honest state rather than pretend a card exists.
    return NextResponse.json({ outcome: outcome.outcome, result: outcome.result }, { status: 200 });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof GroceryError) {
      const status = e.code === "not_found" ? 404 : 409;
      return NextResponse.json({ error: e.code, message: e.message }, { status });
    }
    return serverError("api/grocery/send", e);
  }
}
