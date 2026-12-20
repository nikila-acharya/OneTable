/**
 * /api/memory/[id] — the User's edit/delete on "What your planner knows"
 * (AG04, PRD 7.5: "the User can edit or delete each one").
 *
 *  PATCH {type?, value?, source?}  200 entry | 400 bad_* | 404 not_found | 422 memory_health_fact
 *  DELETE                          200 {ok, weightReset} | 404 not_found
 *
 * A health fact that slipped in through some other path cannot survive an edit:
 * the same guarded writer runs on the NEW value before anything is stored.
 * DELETE goes through forgetMemoryEntry (R5 slice E3): forgetting the LAST
 * active entry that references a dish also clears that dish's learned weight
 * (PRD 5.6 L367 — the entry is what the User was promised control over);
 * `weightReset: true` tells the page it should reload the weights section too.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { MemoryError, MemoryHealthFactRejected, editMemoryEntry, forgetMemoryEntry } from "@/lib/agents/memory";
import { serverError } from "@/lib/api/errors";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { householdId } = await requireUser();
    const { id } = await ctx.params;
    if (!UUID.test(id)) return NextResponse.json({ error: "not_found" }, { status: 404 });
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "bad_json" }, { status: 400 });
    }
    const patch: { type?: string; value?: unknown; source?: string } = {};
    if (typeof body.type === "string") patch.type = body.type;
    if ("value" in body) patch.value = body.value;
    if (typeof body.source === "string") patch.source = body.source;
    if (!patch.type && patch.value === undefined && patch.source === undefined) {
      return NextResponse.json({ error: "bad_request", message: "nothing to change" }, { status: 400 });
    }
    const entry = await editMemoryEntry(getDb(), householdId, id, patch);
    return NextResponse.json({ entry });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof MemoryHealthFactRejected) {
      return NextResponse.json({ error: e.code, message: e.message, hits: e.hits }, { status: 422 });
    }
    if (e instanceof MemoryError) {
      return NextResponse.json({ error: e.code, message: e.message }, { status: e.code === "not_found" ? 404 : 400 });
    }
    return serverError("api/memory/[id] PATCH", e);
  }
}

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { householdId } = await requireUser();
    const { id } = await ctx.params;
    if (!UUID.test(id)) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const { orphanedWeightKey } = await forgetMemoryEntry(getDb(), householdId, id);
    return NextResponse.json({ ok: true, id, weightReset: orphanedWeightKey !== null });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (e instanceof MemoryError) {
      return NextResponse.json({ error: e.code, message: e.message }, { status: e.code === "not_found" ? 404 : 400 });
    }
    return serverError("api/memory/[id] DELETE", e);
  }
}

/** Placeholder-free db access kept as a function so the PATCH path reads the
 *  same way as every other route here. */
function db_hh(_householdId: string) {
  return getDb();
}
