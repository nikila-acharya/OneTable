/**
 * GET /api/memory — "What your planner knows" (AG04, PRD 7.5 L524).
 * Lists every ACTIVE preference entry with its source for the signed-in
 * household only. Health facts cannot be in these rows by construction
 * (src/lib/agents/memory.ts refuses them at write time), so this read path
 * needs no redaction layer of its own.
 */
import { NextResponse } from "next/server";
import { requireUser, AuthenticationError } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { listMemory } from "@/lib/agents/memory";
import { serverError } from "@/lib/api/errors";

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const entries = await listMemory(getDb(), householdId);
    return NextResponse.json({ entries });
  } catch (e) {
    if (e instanceof AuthenticationError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    return serverError("api/memory", e);
  }
}
