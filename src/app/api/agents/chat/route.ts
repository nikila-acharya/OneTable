/**
 * /api/agents/chat — the household's agent conversation (WP-4.3/4.4).
 *
 * POST: send one message to the Coordinator. The household comes from the
 * session (requireUser), never the body, so a client cannot address another
 * household's agents. The run, both chat messages, every Guardian verdict
 * (guardian_decision), and every tool call (agent_action, via the tool
 * registry) are persisted to the agent tables that already exist in
 * db/schema.ts. Delegation runs over the canonical WP-0.5 registry
 * (src/lib/agents/team.ts): permission levels are manifest-fixed, P-level
 * proposals write real approval rows the Inbox decides on, and denied
 * attempts are logged like everything else.
 *
 * The turn pipeline itself lives in src/lib/agents/turn.ts (WP-4.11): the
 * team eval suite runs the PRODUCTION path through it, so the route stays a
 * thin auth-and-respond wrapper — the evals and the app can never drift
 * apart into "tested path" vs "shipped path".
 *
 * GET: the last 50 messages of the household's thread (the chat page's
 * history on load — the thread lives in agent_message, so reload and other
 * devices see the same conversation).
 *
 * Streaming: replies arrive whole. AG01 names "streamed replies" and the
 * runtime is now real, but SSE over serverless is not built in this pass —
 * the user-visible effect is a typing indicator then the full answer. Noted
 * as a known gap for Gate AG rather than quietly claimed.
 */
import { NextResponse } from "next/server";
import { AuthenticationError, requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { runChatTurn } from "@/lib/agents/turn";
import { listMessages } from "@/lib/agents/persistence";
import { serverError } from "../../../../lib/api/errors";

export async function GET() {
  try {
    const { householdId } = await requireUser();
    const messages = await listMessages(getDb(), householdId, 50);
    return NextResponse.json({ messages });
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/agents/chat GET", e);
  }
}

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return NextResponse.json({ error: "message_required" }, { status: 400 });

  try {
    const { userId, householdId } = await requireUser();
    const result = await runChatTurn(getDb(), { householdId, userId }, message);
    return NextResponse.json(result);
  } catch (e) {
    if (e instanceof AuthenticationError) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return serverError("api/agents/chat", e);
  }
}
