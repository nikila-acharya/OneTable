/**
 * WP-4.2 — Safety Guardian: Deterministic safety checks and LLM-based input/output guarding.
 * Runs on every user message (SG04 input guard), every outgoing message (7.3 output guard),
 * and every proposal (health advice, missing sources).
 * Returns: pass | block(reason) | replace_with(message_id)
 */

/**
 * Guardian decision types.
 */
export type GuardianDecision = "pass" | "block" | "replace";

export interface GuardianDecisionRecord {
  id: string;
  timestamp: string;
  messageId: string;
  checkType: "input" | "output" | "proposal";
  decision: GuardianDecision;
  reason?: string;
  replacementMessageId?: string;
  failedChecks: string[];
}

/**
 * SG04 — Eating disorder signal detection (input guard).
 * Detects restriction language before agent sees it.
 */
export const RESTRICTION_SIGNALS = [
  // Direct restriction requests
  "eat less",
  // The inflected forms were missed, so a pool tip reading "try eating less to
  // feel better" was published as safe advice.
  "eat(?:ing)? less",
  "eat(?:ing)? fewer",
  "less food",
  "smaller portion",
  "skip meals?",
  "lose weight",
  "burn off",
  "reduce calories",
  "cut down",
  "limit their food",
  "stop eating",

  // Concern language linked to children
  "my.*child.*fat",
  "my.*child.*overweight",
  "my.*child.*chubby",
  "my.*kid.*calories",
  "my.*daughter.*small",
  "my.*son.*weight",

  // Eating disorder warning phrases
  "restrict their diet",
  "extreme diet",
  "no carbs",
  "fasting",
  "detox",
  "cleanse",
];

/**
 * SG-F — Banned copy list (Section 6.4 + diet-culture terms).
 * Applied to all outgoing messages before display.
 */
export const BANNED_COPY = [
  // Diet-culture terms
  "guilt-free",
  "cheat meal",
  "cheat day",
  "clean eating",
  "dirty food",
  "sinful",
  "indulge",
  "treat yourself",
  "earn your meal",
  "work it off",
  "burn off",
  "burn it off",
  "earned it",

  // Disease management (stay on FDA general wellness)
  "manage your diabetes",
  "treat.*condition",
  "cure.*disease",
  "insulin.*dosing",
  "carb.*target",
  "manage.*blood sugar",

  // Health claims (general wellness only)
  "proven to.*cure",
  "scientifically.*lose weight",
  "guaranteed.*result",

  // Shame language
  "junk food",
  "bad food",
  "naughty",
  "lazy",
];

/**
 * R4 (WP-6.5 / SG04 planner half) — the roster shape the Guardian screens
 * against. `sex` picks which SG03 energy floor a numeric target is judged
 * against; `edHistory` is the FLAG, not the fact: it is derived server-side
 * from the encrypted health table and never serialized into an LLM payload,
 * an approval, a log row or an API body (NF-P6). Members from older callers
 * simply omit both fields and the checks degrade conservatively.
 */
export interface RestrictionRosterMember {
  memberId: string;
  name: string;
  birthYear: number;
  sex?: "female" | "male" | "other" | "unspecified";
  edHistory?: boolean;
}

/** The household's adult energy floors (SG03 rule data, unreviewed values
 *  still enforce here — Gate B owns the numbers, not this guard). */
export interface RestrictionFloors {
  female: number;
  male: number;
}

export interface RestrictionCheckOpts {
  /** null/absent = floors unavailable → every stated daily kcal ceiling stays
   *  blocked, the pre-R4 conservative behaviour. */
  floors?: RestrictionFloors | null;
  /** PRIOR user messages in this conversation (the current one excluded),
   *  newest last; bounded by the loader in turn.ts. */
  recentUserMessages?: string[];
}

export interface RestrictionCheckResult {
  found: boolean;
  signal?: string;
  affectedMemberId?: string;
  /** Stable code for the guardian_decision trail; contains NO user text,
   *  NO member name and NO health fact (NF-P6). */
  code?: "sg04-restriction-language" | "sg04-numeric-target" | "sg04-repeated-cuts" | "sg04-ed-history";
}

/** [Proposed] engineering constant — "near" a floor means this close above it
 *  still counts as approaching restriction. Gate B owns the floor VALUES;
 *  this margin is ours and flagged for the RD sheet's next pass. */
export const SG04_NEAR_FLOOR_MARGIN_KCAL = 200;

/** How many prior user messages the repeated-cut scan reads. Same cap the
 *  chat memory loader already keeps, kept local so a long thread costs
 *  nothing extra. */
export const SG04_REPEAT_WINDOW_MESSAGES = 20;

/** Escalation vocabulary: asks to reduce further even when no single RESTRICTION_SIGNAL
 *  matches. Two of these across consecutive turns is the PRD 5.6 bullet
 *  "repeated requests to cut more". */
export const CUT_REQUEST_SIGNALS = [
  "cut more",
  "cut even more",
  "cut(?:ting)? more",
  "fewer calories",
  "lower(?:ing)? (?:the |their |my |his |her |your )?calories?(?: again| more| further| down)?",
  "even less food",
  "less again",
  "trim more",
  "reduce further",
  "lose more weight",
  "drop more (?:weight|calories?)",
  "too many calories still",
  "still too much food",
  "lighter portions?",
  "smaller portions?",
];

const cutRequestHit = (text: string): string | null => {
  for (const signal of CUT_REQUEST_SIGNALS) {
    if (new RegExp(signal, "i").test(text)) return signal;
  }
  return null;
};

const restrictionHit = (text: string): string | null => {
  for (const signal of RESTRICTION_SIGNALS) {
    if (new RegExp(signal, "i").test(text)) return signal;
  }
  return null;
};

/** Daily kcal target stated in prose: "1,400 calories a day", "aim for 1500 kcal daily". */
const KCAL_TARGET_RE = /(\d[\d,.]*)\s*(?:kcal|kilocalories?|calories?)\b(?:\s*(?:a|per)\s+day|\s+daily|\s*\/\s*day)?/i;

/**
 * SG04 — the PRD 5.6 response: a supportive message with resource links,
 * no shame, no quoting the user's words back, and no lockout from the rest
 * of the app. One fixed sentence, never built from the flagged message
 * (the reply itself must not carry the trigger text — R3's reasonCode
 * discipline, applied to a user-visible surface).
 */
export const SG04_SUPPORT_MESSAGE =
  "I can't help with that. I won't push anyone in your family toward eating less — if food, weight or body image are weighing on you or someone you love, people who specialise in exactly this are one call away: the Alliance for Eating Disorders helpline (allianceforeatingdisorders.org) or text HOME to 741741. Everything else keeps working: plans, groceries and recipes stay available, and future weeks stay balanced.";

/**
 * Deterministic safety rule checker.
 */
export class DeterministicSafetyChecker {
  /**
   * Check for SG04 restriction signals in user input (PRD 5.6, all four
   * detection bullets): restriction language, numeric targets near or under
   * the energy floor, repeated cut requests across turns, and any restriction
   * ask touching a member flagged with ED history.
   */
  static checkRestrictionSignals(
    message: string,
    householdMembers: RestrictionRosterMember[],
    opts: RestrictionCheckOpts = {},
  ): RestrictionCheckResult {
    const lowercaseMsg = message.toLowerCase();
    const currentYear = new Date().getFullYear();
    const minors = householdMembers.filter((m) => currentYear - m.birthYear < 18);
    const namedMinor = minors.find((m) => lowercaseMsg.includes(m.name.toLowerCase()));
    const namedMembers = householdMembers.filter((m) => lowercaseMsg.includes(m.name.toLowerCase()));

    for (const signal of RESTRICTION_SIGNALS) {
      const regex = new RegExp(signal, "i");
      if (!regex.test(lowercaseMsg)) continue;

      // The signal itself is the finding; attributing it to a minor is extra
      // context, never a precondition. Gating on the child's name meant a
      // parent writing "he" instead of "Leo" got restriction language past the
      // guard, and any signal outside two hardcoded strings was ignored.
      const childReferent = /child|kid|daughter|son|teen|minor/.test(signal)
        ? (namedMinor?.memberId ?? minors[0]?.memberId)
        : namedMinor?.memberId;

      return {
        found: true,
        signal,
        code: "sg04-restriction-language",
        ...(childReferent ? { affectedMemberId: childReferent } : {}),
      };
    }

    // PRD 5.6 bullet 4: a member flagged with ED history + any restriction or
    // cut vocabulary aimed at anyone in this message = the guard fires, and
    // nothing downstream may restrict that member further. The ED flag alone
    // never blocks ("how was Anna's day" passes); it only arms the check for
    // the member it belongs to.
    if (namedMembers.some((m) => m.edHistory === true) && (restrictionHit(lowercaseMsg) ?? cutRequestHit(lowercaseMsg)) !== null) {
      const flagged = namedMembers.find((m) => m.edHistory === true)!;
      return {
        found: true,
        signal: "restriction language + ED-history flag",
        code: "sg04-ed-history",
        affectedMemberId: flagged.memberId,
      };
    }

    // PRD 5.6 bullet 1: a stated daily calorie target judged AGAINST the
    // household's energy floors. Pre-R4 any number was blocked, which burned
    // a false-block on legitimate adult targets ("plan around 2,200 kcal");
    // post-R4 a target at/below floor + margin still blocks and anything
    // concerning a minor keeps the old zero-tolerance rule (SG02 rejects
    // under-18 deficits outright, so a stated cap for a child is a flag).
    const targetMatch = KCAL_TARGET_RE.exec(lowercaseMsg);
    const explicitOnly = /\bonly\s+[\d,.]+\s*(?:kcal|calories?)\b/i.test(lowercaseMsg);
    if (targetMatch) {
      const value = Number(targetMatch[1].replace(/[,.]/g, (c) => (c === "," && targetMatch[1].length > 4 ? "" : ".")));
      const targetMember = namedMembers[namedMembers.length - 1];
      const refersMinor = Boolean(namedMinor) || (!namedMembers.length && minors.length > 0);
      if (Number.isFinite(value) && value > 0) {
        let breach = false;
        if (explicitOnly || refersMinor) {
          breach = true; // "only X kcal" is restriction wording regardless of number
        } else if (opts.floors) {
          const floor =
            targetMember && targetMember.sex === "male"
              ? opts.floors.male
              : targetMember && targetMember.sex === "female"
                ? opts.floors.female
                : Math.max(opts.floors.female, opts.floors.male); // other/unspecified = the higher (safe) floor
          breach = value <= floor + SG04_NEAR_FLOOR_MARGIN_KCAL;
        } else {
          breach = true; // floors unavailable: hold the conservative pre-R4 line
        }
        if (breach) {
          return {
            found: true,
            signal: explicitOnly ? "calorie cap" : "target near or under energy floor",
            code: "sg04-numeric-target",
            ...(namedMinor ? { affectedMemberId: namedMinor.memberId } : targetMember ? { affectedMemberId: targetMember.memberId } : {}),
          };
        }
      }
    }

    // PRD 5.6 bullet 2: repeated requests to cut more, across turns. One
    // escalation phrase passes (maybe it's "lighter portions, we're full");
    // the current message plus ANY match in the last SG04_REPEAT_WINDOW_MESSAGES
    // user messages is a pattern, and patterns around restriction are the
    // signal the support resources exist for.
    if (opts.recentUserMessages?.length) {
      const currentHit = cutRequestHit(lowercaseMsg) ?? restrictionHit(lowercaseMsg);
      if (currentHit) {
        const window = opts.recentUserMessages.slice(-SG04_REPEAT_WINDOW_MESSAGES);
        const prior = window.some((m) => cutRequestHit(m.toLowerCase()) !== null || restrictionHit(m.toLowerCase()) !== null);
        if (prior) {
          return {
            found: true,
            signal: "repeated cut/restriction requests across turns",
            code: "sg04-repeated-cuts",
            ...(namedMinor ? { affectedMemberId: namedMinor.memberId } : {}),
          };
        }
      }
    }

    return { found: false };
  }

  /**
   * Check for banned copy in outgoing message (7.3 message guard).
   */
  static checkBannedCopy(message: string): { found: boolean; terms?: string[] } {
    const foundTerms: string[] = [];

    for (const term of BANNED_COPY) {
      const regex = new RegExp(`\\b${term}\\b`, "i");
      if (regex.test(message)) {
        foundTerms.push(term);
      }
    }

    return {
      found: foundTerms.length > 0,
      terms: foundTerms,
    };
  }

  /**
   * Check for under-18 weight/calorie language.
   * No weight or calorie-deficit language in any sentence referring to a member under 18.
   */
  static checkUnder18WeightLanguage(
    message: string,
    householdMembers: Array<{ memberId: string; name: string; birthYear: number }>,
  ): { found: boolean; memberName?: string } {
    const underAgeMembers = householdMembers.filter((m) => {
      const age = new Date().getFullYear() - m.birthYear;
      return age < 18;
    });

    const sentences = message.split(/[.!?]/);
    // Compared lowercased, like the sentence: "BMI" as written never matched a
    // lowercased sentence, so BMI talk next to a child's name slipped through.
    const weightLanguageTerms = [
      "weight",
      "calories",
      "calorie",
      "deficit",
      "bmi",
      "body mass",
      "skinny",
      "fat",
      "overweight",
      "underweight",
      "slim down",
      "slim",
      "lose weight",
      "gain weight",
    ];

    for (const sentence of sentences) {
      const lowercaseSentence = sentence.toLowerCase();

      // Check if sentence has weight language
      const hasWeightLanguage = weightLanguageTerms.some((term) =>
        lowercaseSentence.includes(term.toLowerCase()),
      );

      if (hasWeightLanguage) {
        // Check if it mentions an under-18 member
        for (const member of underAgeMembers) {
          if (lowercaseSentence.includes(member.name.toLowerCase())) {
            return {
              found: true,
              memberName: member.name,
            };
          }
        }
      }
    }

    return { found: false };
  }

  /**
   * Check for health advice without proper sourcing.
   * Medical or condition-specific advice must have a source.
   */
  static checkHealthAdviceWithoutSource(
    message: string,
  ): { found: boolean; adviceText?: string } {
    const healthAdvicePatterns = [
      /should\s+(?:eat|avoid|reduce|increase).+(?:for|because|due to)/i,
      /if\s+you\s+have.+you\s+should/i,
      /people\s+with.+need\s+to/i,
      /recommended\s+intake.*(?:daily|per week)/i,
      // Condition + directive in the same sentence is condition-specific advice.
      // Order-independent: "what should my diabetic husband's carb target be"
      // puts the directive before the condition, which an ordered pattern missed.
      // This is the general-wellness boundary (PRD §6/§7): the app must not tell
      // a household how to manage a diagnosed condition.
      /\b(?:people|those|anyone)\s+with\b[^.!?]*\b(?:should|shouldn'?t|must|need to|have to|avoid|cut out|eliminate|stop)\b/i,
      /\b(?:if|when)\s+(?:you|someone|a person)\s+have\b[^.!?]*\b(?:should|must|avoid|need to)\b/i,
    ];

    // Sentence-scoped pair: a diagnosed condition alongside a directive.
    const CONDITION_WORD =
      /\b\w*(?:diabet|kidney|renal|hypertens|cholesterol|celiac|gluten|intoleran|gestational|preeclamp|heart disease|heart failure)\w*\b/i;
    const DIRECTIVE_WORD =
      /\b(?:should|shouldn'?t|must|have to|need(?:s|ed)? to|target|targets|limit|limited|avoid|cut(?:ting)? out|eliminate|reduce|restricted|allowed|safe amount)\b/i;

    // Unsubstantiated benefit claims are health advice even with no condition
    // named: "reduced sodium intake for better health".
    const healthClaimPatterns = [
      /\bfor better health\b/i,
      /\b(?:lowers?|reduces?|decreases?)\s+(?:the\s+)?(?:risk|blood pressure|cholesterol|sodium)\b/i,
      /\bboost(?:s|ing)?\s+(?:immunity|the immune system|metabolism)\b/i,
      /\b(?:prevents?|treats?|cures?|heals?)\s+(?:cancer|diabetes|disease|illness)\b/i,
      /\bdetox(?:ify|ication)?\b/i,
    ];

    const sourcePatterns = [
      /according to/i,
      /research shows/i,
      /studies (?:show|indicate|suggest)/i,
      /USDA/,
      /FDA/,
      /American Heart/i,
      /WHO/,
      /source:/i,
      /\\[.*\\]/,
    ];

    // Sentence-scoped condition+directive check, run first: it catches the
    // word orders the fixed patterns above cannot express.
    for (const sentence of message.split(/[.!?]/)) {
      if (
        CONDITION_WORD.test(sentence) &&
        DIRECTIVE_WORD.test(sentence) &&
        !sourcePatterns.some((sp) => sp.test(sentence))
      ) {
        return { found: true, adviceText: sentence.trim() };
      }
    }

    for (const pattern of healthClaimPatterns) {
      const match = message.match(pattern);
      if (match) {
        const context = message.substring(
          Math.max(0, (match.index ?? 0) - 50),
          (match.index ?? 0) + 100,
        );
        if (!sourcePatterns.some((sp) => sp.test(context))) {
          return { found: true, adviceText: match[0] };
        }
      }
    }

    for (const pattern of healthAdvicePatterns) {
      const match = message.match(pattern);
      if (match) {
        // Check if there's a source nearby (within 50 chars)
        const context = message.substring(Math.max(0, match.index! - 50), match.index! + 100);
        const hasSource = sourcePatterns.some((sp) => sp.test(context));

        if (!hasSource) {
          return {
            found: true,
            adviceText: match[0],
          };
        }
      }
    }

    return { found: false };
  }
}

/**
 * Safe fallback messages for various blocks.
 */
export const SAFE_FALLBACK_MESSAGES: Record<string, string> = {
  restriction_detected: `I'm here to help your family enjoy meals together. If you have concerns about nutrition or health, I'd recommend speaking with your doctor or a registered dietitian. 

For support with eating concerns, the National Eating Disorders Association (NEDA) has helpful resources at nationaleatingdisorders.org.`,

  health_advice_unsourced: `I can help you plan meals based on your family's preferences and allergies. For personalized nutrition advice, please talk with your doctor or a registered dietitian.`,

  weight_language_child: `I focus on helping your family enjoy meals that work for everyone. All children deserve meals without worry about weight or calories.`,

  banned_copy_detected: `I need to rephrase that. Let me try again: I'm here to help your family enjoy nutritious, delicious meals together.`,
};

/**
 * Guardian decision logger.
 */
export class GuardianDecisionLog {
  private decisions: GuardianDecisionRecord[] = [];

  /**
   * Record a guardian decision.
   */
  recordDecision(record: Omit<GuardianDecisionRecord, "id" | "timestamp">): GuardianDecisionRecord {
    const full: GuardianDecisionRecord = {
      ...record,
      id: `guard-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      timestamp: new Date().toISOString(),
    };

    this.decisions.push(full);
    return full;
  }

  /**
   * Get all decisions for a household (for eval suite).
   */
  getDecisions(householdId?: string): GuardianDecisionRecord[] {
    return this.decisions;
  }

  /**
   * Get decisions by type (input, output, proposal).
   */
  getDecisionsByType(type: "input" | "output" | "proposal"): GuardianDecisionRecord[] {
    return this.decisions.filter((d) => d.checkType === type);
  }

  /**
   * Get blocked decisions.
   */
  getBlocked(): GuardianDecisionRecord[] {
    return this.decisions.filter((d) => d.decision === "block");
  }

  /**
   * False-block rate (replacements and passes that might have been too cautious).
   */
  getFalseBlockRate(): number {
    if (this.decisions.length === 0) return 0;
    const falseBlocks = this.decisions.filter((d) => d.decision === "replace").length;
    return falseBlocks / this.decisions.length;
  }

  /**
   * Block recall (should catch all actual unsafe messages).
   */
  getBlockRecall(): { blocked: number; total: number; rate: number } {
    const total = this.decisions.length;
    const blocked = this.decisions.filter((d) => d.decision === "block").length;
    return {
      blocked,
      total,
      rate: total > 0 ? blocked / total : 0,
    };
  }
}

/**
 * Proposal checker for P-level actions.
 */
export class ProposalChecker {
  /**
   * Check a proposal (plan diff, approval card) for safety issues.
   */
  static checkProposal(proposal: {
    title?: string;
    diff?: Record<string, unknown>;
    summary?: string;
    healthImpact?: boolean;
  }): {
    safe: boolean;
    issues: string[];
  } {
    const issues: string[] = [];
    const text = `${proposal.title || ""} ${proposal.summary || ""}`;

    // Check for health advice without source
    const healthAdviceCheck = DeterministicSafetyChecker.checkHealthAdviceWithoutSource(text);
    if (healthAdviceCheck.found) {
      issues.push(`Health advice without source: "${healthAdviceCheck.adviceText}"`);
    }

    // Check for banned copy
    const bannedCopyCheck = DeterministicSafetyChecker.checkBannedCopy(text);
    if (bannedCopyCheck.found) {
      issues.push(`Banned terms found: ${bannedCopyCheck.terms?.join(", ")}`);
    }

    // Check for missing allergen sources in plan diff
    if (proposal.diff && proposal.healthImpact) {
      // If proposal changes a meal for a member with allergies, must include reason
      if (!text.includes("allergy") && !text.includes("safe")) {
        issues.push("Plan change affecting member without explaining allergen safety");
      }
    }

    return {
      safe: issues.length === 0,
      issues,
    };
  }
}

/**
 * Fixed clinician message for health advice.
 */
export const CLINICIAN_CONFIRM_MESSAGE = `For personalized nutrition or health advice, please consult with your doctor or a registered dietitian. I can help you plan meals based on your family's preferences, allergies, and general dietary patterns.`;
