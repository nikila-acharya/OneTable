"use client";

/**
 * The Chat tab (WP-4.3/AG01): one thread with the household's agent team.
 * History loads from the live agent_message thread (GET /api/agents/chat),
 * sends go through the Coordinator (POST), and every reply carries the rich
 * cards it actually produced — a draft plan links its week, a proposal points
 * at the Inbox. Unauthenticated and error states follow the Plan/Groceries
 * tabs. (Token streaming is the documented remaining gap, see the route.)
 */
import { useCallback, useEffect, useState } from "react";
import { ChatUI, type ChatMessage } from "@/components/ChatUI";
import type { CoordinatorResponse } from "@/agent/coordinator";
import "./chat.css";

type State = "loading" | "ready" | "unauthenticated" | "error";

interface WireMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

export default function ChatPage() {
  const [state, setState] = useState<State>("loading");
  const [history, setHistory] = useState<ChatMessage[]>([]);

  useEffect(() => {
    fetch("/api/agents/chat")
      .then(async (res) => {
        if (res.status === 401) return setState("unauthenticated");
        if (!res.ok) return setState("error");
        const data = (await res.json()) as { messages: WireMessage[] };
        setHistory(
          data.messages.map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            timestamp: m.createdAt,
          })),
        );
        setState("ready");
      })
      .catch(() => setState("error"));
  }, []);

  // The route answers with the merged Coordinator reply; ChatUI renders the
  // message plus whatever cards came with it. A Guardian block is NOT an
  // exception path here: the block text is already the safe, guarded reply.
  const send = useCallback(async (text: string): Promise<CoordinatorResponse> => {
    const res = await fetch("/api/agents/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text }),
    });
    if (!res.ok) {
      throw new Error(res.status === 401 ? "Please sign in again." : "We could not reach the agent. Please try again.");
    }
    const data = (await res.json()) as {
      message: string;
      cards?: CoordinatorResponse["cards"];
      blocked?: boolean;
    };
    return {
      success: data.blocked !== true,
      message: data.message,
      cards: data.cards ?? [],
    };
  }, []);

  if (state === "loading") {
    return (
      <main className="ot-chat-page">
        <p role="status">Loading your conversation…</p>
      </main>
    );
  }
  if (state === "unauthenticated") {
    return (
      <main className="ot-chat-page">
        <p role="alert">Please sign in to chat with your household agent.</p>
        <a className="link" href="/onboarding">
          Go to sign in ›
        </a>
      </main>
    );
  }
  if (state === "error") {
    return (
      <main className="ot-chat-page">
        <p role="alert">We could not load your conversation just now. Please try again.</p>
      </main>
    );
  }

  // householdId stays empty on purpose: the server derives the household from
  // the session (the API never accepts one from the client), and the component
  // does not use the field for anything else.
  return (
    <main className="ot-chat-page">
      <ChatUI householdId="" onSendMessage={send} initialMessages={history} />
    </main>
  );
}
