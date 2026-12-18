// src/core/contracts.ts
import { z } from "zod";
var PROTOCOL_VERSION = 1;
var PACKAGE_VERSION = "0.1.0";
function isSupportedProtocolVersion(version) {
  return version === PROTOCOL_VERSION;
}
var entityRefSchema = z.strictObject({
  kind: z.string().min(1).max(80),
  id: z.string().min(1).max(200),
  version: z.number().int().nonnegative()
});
var changeReceiptSchema = z.strictObject({
  receiptId: z.string().uuid(),
  actionId: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  summary: z.string().min(1).max(500),
  changed: z.array(entityRefSchema).max(100),
  undoable: z.boolean()
});
var messagePartSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string().max(32e3) }),
  z.strictObject({ type: z.literal("entity_ref"), entity: entityRefSchema, label: z.string().max(300) }),
  z.strictObject({ type: z.literal("activity"), status: z.enum(["queued", "running", "waiting", "done", "failed"]), text: z.string().max(500) }),
  z.strictObject({ type: z.literal("change_receipt"), receipt: changeReceiptSchema }),
  z.strictObject({ type: z.literal("warning"), text: z.string().max(2e3) })
]);
var interactionMessageSchema = z.strictObject({
  id: z.string().uuid(),
  role: z.enum(["user", "assistant", "system"]),
  parts: z.array(messagePartSchema).min(1).max(100),
  sequence: z.number().int().positive(),
  runId: z.string().uuid().nullable()
});
var interactionEventSchema = z.strictObject({
  protocolVersion: z.literal(1),
  eventId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  sequence: z.number().int().positive(),
  type: z.enum([
    "message.accepted",
    "message.updated",
    "workspace.committed",
    "run.changed",
    "job.changed",
    "proposal.created",
    "proposal.resolved"
  ]),
  revision: z.number().int().nonnegative().optional(),
  payload: z.unknown()
});
var actionEnvelopeSchema = z.strictObject({
  actionId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  expectedRevision: z.number().int().nonnegative(),
  entityVersions: z.array(entityRefSchema).max(100),
  action: z.unknown()
});
function defineAction(type, schema) {
  return {
    type,
    schema,
    create(payload) {
      if (schema) {
        schema.parse(payload);
      }
      return { type, ...payload };
    }
  };
}
var hostCommandEnvelopeSchema = z.strictObject({
  commandId: z.string().uuid(),
  ownerId: z.string().min(1).max(200),
  resourceId: z.string().min(1).max(200),
  expectedVersion: z.number().int().nonnegative(),
  readSet: z.array(entityRefSchema).max(100).optional(),
  command: z.unknown()
});
var hostCommandReceiptSchema = z.strictObject({
  receiptId: z.string().uuid(),
  commandId: z.string().uuid(),
  resourceId: z.string().min(1).max(200),
  resultingVersion: z.number().int().nonnegative(),
  summary: z.string().min(1).max(500),
  changed: z.array(entityRefSchema).max(100),
  committedAt: z.string()
});
var hostResourceBindingSchema = z.strictObject({
  schemaVersion: z.literal(1),
  resourceId: z.string().min(1).max(200),
  resourceKind: z.string().min(1).max(80),
  observedVersion: z.number().int().nonnegative(),
  selectedEntityId: z.string().nullable().optional()
});

// src/core/patch.ts
function escapeJsonPointer(str) {
  return str.replace(/~/g, "~0").replace(/\//g, "~1");
}
function unescapeJsonPointer(str) {
  return str.replace(/~1/g, "/").replace(/~0/g, "~");
}
function parsePointer(path) {
  if (path === "") return [];
  if (!path.startsWith("/")) throw new Error(`Invalid JSON Pointer: "${path}"`);
  return path.slice(1).split("/").map(unescapeJsonPointer);
}
function applyJsonPatch(doc, patch) {
  let root = structuredClone(doc);
  for (const op of patch) {
    const tokens = parsePointer(op.path);
    if (tokens.length === 0) {
      if (op.op === "replace" || op.op === "add") {
        root = structuredClone(op.value);
        continue;
      }
      throw new Error(`Cannot perform op "${op.op}" on document root`);
    }
    let parent = root;
    for (let i = 0; i < tokens.length - 1; i++) {
      const key = tokens[i];
      if (parent === null || typeof parent !== "object") {
        throw new Error(`Cannot traverse path "${op.path}"`);
      }
      parent = parent[key];
    }
    const lastKey = tokens[tokens.length - 1];
    if (op.op === "add") {
      if (Array.isArray(parent)) {
        const index = lastKey === "-" ? parent.length : Number(lastKey);
        if (!Number.isInteger(index) || index < 0 || index > parent.length) {
          throw new Error(`Invalid array index "${lastKey}" for add`);
        }
        parent.splice(index, 0, structuredClone(op.value));
      } else if (parent && typeof parent === "object") {
        parent[lastKey] = structuredClone(op.value);
      } else {
        throw new Error(`Cannot add to non-object parent at "${op.path}"`);
      }
    } else if (op.op === "replace") {
      if (Array.isArray(parent)) {
        const index = Number(lastKey);
        if (!Number.isInteger(index) || index < 0 || index >= parent.length) {
          throw new Error(`Invalid array index "${lastKey}" for replace`);
        }
        parent[index] = structuredClone(op.value);
      } else if (parent && typeof parent === "object") {
        if (!(lastKey in parent)) throw new Error(`Property "${lastKey}" not found for replace`);
        parent[lastKey] = structuredClone(op.value);
      }
    } else if (op.op === "remove") {
      if (Array.isArray(parent)) {
        const index = Number(lastKey);
        if (!Number.isInteger(index) || index < 0 || index >= parent.length) {
          throw new Error(`Invalid array index "${lastKey}" for remove`);
        }
        parent.splice(index, 1);
      } else if (parent && typeof parent === "object") {
        if (!(lastKey in parent)) throw new Error(`Property "${lastKey}" not found for remove`);
        delete parent[lastKey];
      }
    } else if (op.op === "test") {
      const actual = parent?.[lastKey];
      if (JSON.stringify(actual) !== JSON.stringify(op.value)) {
        throw new Error(`Test operation failed at "${op.path}"`);
      }
    } else {
      throw new Error(`Unsupported JSON Patch operation: "${op.op}"`);
    }
  }
  return root;
}
function generateJsonPatch(prev, next, basePath = "") {
  const patch = [];
  if (prev === next) return patch;
  if (prev === null || next === null || typeof prev !== "object" || typeof next !== "object" || Array.isArray(prev) !== Array.isArray(next)) {
    patch.push({ op: "replace", path: basePath, value: next });
    return patch;
  }
  if (Array.isArray(prev) && Array.isArray(next)) {
    if (prev.length === next.length) {
      for (let i = 0; i < prev.length; i++) {
        const itemPath = `${basePath}/${i}`;
        patch.push(...generateJsonPatch(prev[i], next[i], itemPath));
      }
    } else {
      patch.push({ op: "replace", path: basePath, value: next });
    }
    return patch;
  }
  const prevObj = prev;
  const nextObj = next;
  const prevKeys = Object.keys(prevObj);
  const nextKeys = Object.keys(nextObj);
  for (const k of prevKeys) {
    if (!(k in nextObj)) {
      patch.push({ op: "remove", path: `${basePath}/${escapeJsonPointer(k)}` });
    }
  }
  for (const k of nextKeys) {
    const keyPath = `${basePath}/${escapeJsonPointer(k)}`;
    if (!(k in prevObj)) {
      patch.push({ op: "add", path: keyPath, value: nextObj[k] });
    } else {
      patch.push(...generateJsonPatch(prevObj[k], nextObj[k], keyPath));
    }
  }
  return patch;
}
function getValueByPointer(doc, path) {
  if (path === "") return doc;
  const tokens = parsePointer(path);
  let current = doc;
  for (const token of tokens) {
    if (current === null || typeof current !== "object") return void 0;
    if (!(token in current)) return void 0;
    current = current[token];
  }
  return current;
}
function invertJsonPatch(doc, patch) {
  const inverted = [];
  for (let i = patch.length - 1; i >= 0; i--) {
    const op = patch[i];
    if (op.path === "") {
      inverted.push({ op: "replace", path: "", value: structuredClone(doc) });
      continue;
    }
    if (op.op === "add") {
      inverted.push({ op: "remove", path: op.path });
    } else if (op.op === "remove") {
      const prevVal = getValueByPointer(doc, op.path);
      inverted.push({ op: "add", path: op.path, value: structuredClone(prevVal) });
    } else if (op.op === "replace") {
      const prevVal = getValueByPointer(doc, op.path);
      inverted.push({ op: "replace", path: op.path, value: structuredClone(prevVal) });
    } else {
      throw new Error(`Unsupported JSON Patch operation for inversion: "${op.op}"`);
    }
  }
  return inverted;
}

// src/core/reducer.ts
function mergeMessages(existing, incoming) {
  if (existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;
  const incomingById = new Map(incoming.map((m) => [m.id, m]));
  const merged = [];
  const seen = /* @__PURE__ */ new Set();
  for (const msg of existing) {
    merged.push(incomingById.get(msg.id) ?? msg);
    seen.add(msg.id);
  }
  for (const msg of incoming) {
    if (!seen.has(msg.id)) {
      merged.push(msg);
      seen.add(msg.id);
    }
  }
  merged.sort((a, b) => a.sequence - b.sequence);
  return merged;
}
function reduceInteraction(state, input) {
  if (input.kind === "snapshot") {
    if (input.workspaceId !== state.workspaceId) return state;
    return {
      ...state,
      revision: input.revision,
      sequence: input.sequence,
      view: input.view,
      messages: mergeMessages(state.messages, input.messages),
      connection: "live"
    };
  }
  if (input.kind === "request_pending") {
    return { ...state, pending: { ...state.pending, [input.actionId]: "pending" } };
  }
  if (input.kind === "request_failed") {
    const pending = { ...state.pending, [input.actionId]: "failed" };
    return { ...state, pending };
  }
  if (input.kind === "connection") {
    return { ...state, connection: input.value };
  }
  const parsed = interactionEventSchema.safeParse(input.event);
  if (!parsed.success || parsed.data.workspaceId !== state.workspaceId) return state;
  const event = parsed.data;
  if (event.sequence <= state.sequence) return state;
  if (event.sequence !== state.sequence + 1) {
    return { ...state, connection: "reset_required" };
  }
  if (event.type === "message.accepted" && event.payload?.message) {
    const msg = event.payload.message;
    const messages = state.messages.some((m) => m.id === msg.id) ? state.messages.map((m) => m.id === msg.id ? msg : m) : [...state.messages, msg];
    return { ...state, sequence: event.sequence, messages, connection: "live" };
  }
  if (event.type === "workspace.committed" && event.revision !== void 0) {
    if (event.revision <= state.revision) return { ...state, sequence: event.sequence, connection: "live" };
    const payload = event.payload;
    if (payload?.patch && state.view) {
      try {
        const nextView = applyJsonPatch(state.view, payload.patch);
        return { ...state, sequence: event.sequence, revision: event.revision, view: nextView, connection: "live" };
      } catch {
      }
    }
    if (payload?.snapshot !== void 0) {
      return { ...state, sequence: event.sequence, revision: event.revision, view: payload.snapshot, connection: "live" };
    }
    return { ...state, sequence: event.sequence, revision: event.revision, connection: "live" };
  }
  return { ...state, sequence: event.sequence, connection: "live" };
}

// src/core/progress-ux.ts
function hashSeed(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
function pickDeterministic(items, seed, offset = 0) {
  const index = Math.abs(seed + offset * 7919) % items.length;
  return items[index];
}
function formatShortTopic(raw, maxLength = 34) {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/\s+/g, " ");
  if (!cleaned) return null;
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 3)).trimEnd()}\u2026`;
}
var DEFAULT_STEP_COUNTS = [2, 3, 4, 5, 3, 4, 2, 5];
function pickStepCount(seed, allowedCounts = DEFAULT_STEP_COUNTS) {
  const list = allowedCounts.length > 0 ? allowedCounts : DEFAULT_STEP_COUNTS;
  return list[seed % list.length];
}
function interpolateTopic(template, topic, fallbackTopic = "your request") {
  return template.replace(/\{\{topic\}\}/g, topic || fallbackTopic);
}
var DEFAULT_GENERAL_POOLS = {
  stage1: [
    "Processing your query",
    "Reading your message",
    "Tuning in to your question",
    "Unpacking your thought"
  ],
  stage2: [
    "Mapping concepts around {{topic}}",
    "Exploring foundational mental models",
    "Structuring a clear pathway",
    "Identifying high-impact focus areas"
  ],
  stage3: [
    "Connecting context to practical actions",
    "Sequencing milestones from the ground up",
    "Curating relevant angles & examples"
  ],
  stage4: [
    "Tailoring depth & structure",
    "Calibrating recommendations to your goal",
    "Sharpening key takeaways"
  ],
  stage5: [
    "Drafting tailored response",
    "Putting together your action plan",
    "Weaving everything into a clear reply"
  ]
};
function buildVariedSteps({
  seedKey,
  topic,
  isActive,
  activePhaseIndex,
  minRunningIndex = 0,
  idPrefix = "ib-step",
  pools = DEFAULT_GENERAL_POOLS,
  allowedCounts
}) {
  const shortTopic = formatShortTopic(topic);
  const seed = hashSeed(seedKey);
  const count = pickStepCount(seed, allowedCounts);
  const stageArray = [
    pools.stage1,
    pools.stage2,
    pools.stage3,
    pools.stage4,
    pools.stage5
  ];
  let selectedPoolIndices;
  if (count === 2) {
    selectedPoolIndices = [0, 4];
  } else if (count === 3) {
    selectedPoolIndices = [0, 1, 4];
  } else if (count === 4) {
    selectedPoolIndices = [0, 1, 2, 4];
  } else {
    selectedPoolIndices = [0, 1, 2, 3, 4];
  }
  const runningIdx = Math.min(
    Math.max(minRunningIndex, activePhaseIndex),
    selectedPoolIndices.length - 1
  );
  return selectedPoolIndices.map((poolIdx, idx) => {
    const rawTemplate = pickDeterministic(stageArray[poolIdx], seed, idx + 1);
    const label = interpolateTopic(rawTemplate, shortTopic, "your goal");
    if (!isActive) {
      return { id: `${idPrefix}-${idx}`, label, state: "complete" };
    }
    const state = idx < runningIdx ? "complete" : idx === runningIdx ? "running" : "pending";
    return {
      id: `${idPrefix}-${idx}`,
      label,
      state
    };
  });
}
function buildVariedSearchSteps({
  goal,
  query,
  intentVersion = 0,
  isSearching,
  activePhaseIndex,
  resourcePlural = "cohorts"
}) {
  const rawTopic = query?.trim() || goal?.trim() || "";
  const shortTopic = formatShortTopic(rawTopic);
  const seed = hashSeed(`search::${rawTopic.toLowerCase()}::${intentVersion}::${resourcePlural}`);
  const count = pickStepCount(seed);
  const stage1Pool = shortTopic ? [
    `Reading your prompt on ${shortTopic}`,
    `Unpacking "${shortTopic}"`,
    `Parsing your interest in ${shortTopic}`,
    `Tuning in to ${shortTopic}`,
    `Capturing your learning focus`,
    `Processing your query`
  ] : [
    "Processing your query",
    "Reading your learning prompt",
    "Unpacking what you want to explore",
    "Capturing your curiosity",
    "Parsing your topic focus"
  ];
  const stage2Pool = shortTopic ? [
    `Mapping key concepts in ${shortTopic}`,
    `Understanding your learning goal`,
    `Identifying core pillars for ${shortTopic}`,
    `Scoping skill depth & prerequisites`,
    `Framing a study trajectory for ${shortTopic}`,
    `Distilling key themes & milestones`
  ] : [
    "Understanding your learning goal",
    "Mapping core concepts & skill depth",
    "Identifying foundational pillars",
    "Scoping a practical learning arc",
    "Distilling key study themes"
  ];
  const stage3Pool = shortTopic ? [
    `Scanning live ${resourcePlural} for ${shortTopic}`,
    `Searching community ${resourcePlural} for matches`,
    `Looking for active ${shortTopic} study groups`,
    `Checking ongoing peer ${resourcePlural} & syllabi`,
    `Exploring public ${resourcePlural} in this space`
  ] : [
    `Searching ${resourcePlural} for you`,
    `Scanning active community ${resourcePlural}`,
    `Looking for matching study groups`,
    `Checking live peer ${resourcePlural} & syllabi`,
    `Exploring public learning ${resourcePlural}`
  ];
  const stage4Pool = [
    "Comparing curriculum depth & pacing",
    "Filtering by topic relevance & structure",
    `Ranking the closest ${resourcePlural.replace(/s$/, "")} matches`,
    "Checking studio templates & starting paths",
    "Weighing peer group fit & study rhythm"
  ];
  const stage5Pool = [
    "Preparing your workspace canvas",
    "Lining up recommendations & studio tools",
    "Setting up your studio view",
    "Finalizing matches & next steps",
    "Opening your tailored workspace"
  ];
  let selectedLabels;
  if (count === 2) {
    selectedLabels = [
      pickDeterministic(stage1Pool, seed, 1),
      pickDeterministic(stage3Pool, seed, 2)
    ];
  } else if (count === 3) {
    selectedLabels = [
      pickDeterministic(stage1Pool, seed, 1),
      pickDeterministic(stage2Pool, seed, 2),
      pickDeterministic(stage3Pool, seed, 3)
    ];
  } else if (count === 4) {
    selectedLabels = [
      pickDeterministic(stage1Pool, seed, 1),
      pickDeterministic(stage2Pool, seed, 2),
      pickDeterministic(stage3Pool, seed, 3),
      pickDeterministic(stage5Pool, seed, 4)
    ];
  } else {
    selectedLabels = [
      pickDeterministic(stage1Pool, seed, 1),
      pickDeterministic(stage2Pool, seed, 2),
      pickDeterministic(stage3Pool, seed, 3),
      pickDeterministic(stage4Pool, seed, 4),
      pickDeterministic(stage5Pool, seed, 5)
    ];
  }
  const runningIdx = Math.min(Math.max(1, activePhaseIndex), selectedLabels.length - 1);
  return selectedLabels.map((label, idx) => {
    if (!isSearching) {
      return { id: `search-step-${idx}`, label, state: "complete" };
    }
    const state = idx < runningIdx ? "complete" : idx === runningIdx ? "running" : "pending";
    return {
      id: `search-step-${idx}`,
      label,
      state
    };
  });
}
function buildVariedTurnSteps({
  latestUserText,
  goal,
  step,
  hasLessons = false,
  runId,
  activePhaseIndex
}) {
  const trimmed = latestUserText.trim();
  const shortTopic = formatShortTopic(goal || trimmed);
  const seed = hashSeed(`turn::${trimmed.toLowerCase()}::${step ?? ""}::${runId ?? ""}`);
  const count = pickStepCount(seed);
  const isCohortStart = /\b(?:start|create|build|make|launch)\b.*\b(?:cohort|course|curriculum|studio|workspace|project)\b|\bcreate\s+my\s+own\b/i.test(trimmed);
  const isCohortSearch = /\b(?:search|find|look\s+for|similar|browse)\b.*\b(?:cohorts?|courses?|projects?|templates?)\b/i.test(trimmed);
  const isNextStepsQuery = /\b(?:what\s+should\s+i\s+do|where\s+do\s+i\s+start|how\s+do\s+i\s+start|what\s+now|next\s+step|help\s+me\s+start)\b/i.test(trimmed);
  let pool;
  if (isCohortStart) {
    pool = [
      ["Reading your studio request", "Noting your cohort preferences", "Locking in your cohort direction"],
      ["Preparing cohort creation studio", "Configuring your curriculum workspace", "Spinning up the studio canvas"],
      ["Structuring starting options", "Setting up material & goal pathways", "Aligning study pacing defaults"],
      ["Opening cohort studio", "Launching your builder workspace", "Handing off to the studio canvas"],
      ["Drafting your kickoff guide", "Putting together initial suggestions", "Ready to build together"]
    ];
  } else if (isCohortSearch) {
    pool = [
      ["Reading your search refinement", "Parsing your updated criteria", "Checking your topic filters"],
      ["Understanding your learning goal", "Mapping related subject areas", "Scoping target skill level"],
      ["Looking for similar cohorts", "Scanning community study groups", "Searching public cohort directory"],
      ["Comparing cohort syllabi & pacing", "Filtering closest topic matches", "Weighing curriculum overlap"],
      ["Summarizing cohort options", "Preparing recommendations", "Wrapping up search insights"]
    ];
  } else if (isNextStepsQuery) {
    pool = [
      ["Checking where we are in your studio", "Reading your question", "Reviewing your current workspace state"],
      [
        shortTopic ? `Looking at your ${shortTopic} goal` : "Reviewing your learning goal",
        "Evaluating the best starting angle",
        "Mapping practical first milestones"
      ],
      ["Sketching a clear action plan", "Weighing self-paced vs. source-led paths", "Organizing concrete next steps"],
      ["Tailoring recommendations to your pace", "Picking the highest-leverage first move", "Structuring a week-by-week preview"],
      ["Drafting your next-steps guide", "Putting together clear options", "Polishing your roadmap advice"]
    ];
  } else if (step === "review" || step === "ready" || hasLessons) {
    pool = [
      ["Reading your curriculum feedback", "Parsing your adjustment request", "Checking your lesson notes"],
      ["Reviewing your curriculum structure", "Inspecting current questline modules", "Scanning lesson objectives & flow"],
      ["Evaluating pacing & topic sequence", "Aligning module depth with your goal", "Checking prerequisite transitions"],
      ["Refining lesson breakdown", "Updating syllabus recommendations", "Polishing module takeaways"],
      ["Drafting tailored response", "Summarizing curriculum updates", "Preparing your updated plan"]
    ];
  } else if (step === "material_input" || step === "discovery") {
    pool = [
      ["Reading your source notes", "Parsing your material preferences", "Capturing your reference criteria"],
      ["Analyzing your learning sources", "Scanning source coverage & depth", "Extracting core concepts from materials"],
      ["Connecting sources to your study goal", "Mapping readings to practical milestones", "Identifying high-signal sections"],
      ["Structuring source-backed takeaways", "Organizing reference highlights", "Weighing source difficulty"],
      ["Drafting tailored response", "Synthesizing source insights", "Preparing your study breakdown"]
    ];
  } else {
    pool = [
      ["Processing your query", "Reading your message", "Tuning in to your question", "Unpacking your thought"],
      [
        shortTopic ? `Mapping concepts around ${shortTopic}` : "Mapping your learning pathway",
        "Exploring foundational mental models",
        "Structuring a clear learning arc",
        "Identifying high-impact subtopics"
      ],
      ["Connecting theory to hands-on practice", "Sequencing milestones from basics up", "Curating practical study angles"],
      ["Tailoring depth & weekly rhythm", "Calibrating examples to your goal", "Sharpening key takeaways"],
      ["Drafting tailored response", "Putting together your learning plan", "Weaving everything into a clear reply"]
    ];
  }
  let stageIndices;
  if (count === 2) {
    stageIndices = [0, 4];
  } else if (count === 3) {
    stageIndices = [0, 1, 4];
  } else if (count === 4) {
    stageIndices = [0, 1, 2, 4];
  } else {
    stageIndices = [0, 1, 2, 3, 4];
  }
  const runningIdx = Math.min(Math.max(0, activePhaseIndex), stageIndices.length - 1);
  return stageIndices.map((poolIdx, idx) => {
    const label = pickDeterministic(pool[poolIdx], seed, idx + 1);
    const state = idx < runningIdx ? "complete" : idx === runningIdx ? "running" : "pending";
    return {
      id: `turn-step-${idx}`,
      label,
      state
    };
  });
}
function buildVariedSearchSummary({
  goal,
  step,
  status,
  matchCount,
  intentVersion = 0,
  isSearching,
  createCtaLabel = "Create your own cohort",
  resourceSingular = "cohort",
  resourcePlural = "cohorts"
}) {
  if (isSearching) return null;
  const topicLabel = goal?.trim() || "your learning goal";
  const seed = hashSeed(`summary::${topicLabel.toLowerCase()}::${step ?? ""}::${status ?? ""}::${matchCount}::${intentVersion}`);
  if (step === "recommendations") {
    if (status === "failed") {
      const failedTemplates = [
        `I hit a snag while checking public ${resourcePlural} for **${topicLabel}**. I\u2019ve opened the studio panel on the right so you can retry the search or jump straight into **${createCtaLabel}**.`,
        `I couldn\u2019t finish searching public ${resourcePlural} for **${topicLabel}** just now. You can retry from the right-hand panel or click **${createCtaLabel}** to start building right away.`,
        `Our ${resourceSingular} directory didn\u2019t respond in time for **${topicLabel}**, so I\u2019ve opened the studio on the right \u2014 feel free to retry the search or spin up your own custom ${resourceSingular}!`,
        `Something interrupted the ${resourceSingular} lookup for **${topicLabel}**. No worries \u2014 the workspace on the right is open so you can retry or click **${createCtaLabel}** to design your own plan.`
      ];
      return pickDeterministic(failedTemplates, seed);
    }
    if (matchCount > 0) {
      const noun = matchCount === 1 ? resourceSingular : resourcePlural;
      const pron = matchCount === 1 ? "it" : "them";
      const matchTemplates = [
        `I found **${matchCount}** matching community ${noun} for **${topicLabel}** and lined ${pron} up on the right. Browse the matches to join one, or click **${createCtaLabel}** to craft a custom syllabus.`,
        `Good news \u2014 there ${matchCount === 1 ? "is" : "are"} **${matchCount}** active community ${noun} around **${topicLabel}**! Check ${pron} out in the right panel, or hit **${createCtaLabel}** if you want a tailored plan.`,
        `I\u2019ve pulled up **${matchCount}** public ${noun} related to **${topicLabel}** on the right. You can hop into an existing group or click **${createCtaLabel}** to build from scratch.`,
        `We spotted **${matchCount}** community ${noun} exploring **${topicLabel}**! Take a look on the right to see if the pacing fits, or choose **${createCtaLabel}** to design your own journey.`,
        `I scanned our directory for **${topicLabel}** and found **${matchCount}** matching ${noun} (now open on the right). Join a group that resonates, or start fresh with **${createCtaLabel}**.`,
        `There ${matchCount === 1 ? "is" : "are"} **${matchCount}** peer ${noun} for **${topicLabel}** ready to explore on the right. Feel free to join ${pron}, or tell me here how you\u2019d like to customize your own ${resourceSingular}!`
      ];
      return pickDeterministic(matchTemplates, seed);
    }
    const zeroMatchTemplates = [
      `I searched our public ${resourcePlural} for **${topicLabel}**, and no matching community ${resourcePlural} exist yet. I\u2019ve opened the studio on the right \u2014 click **${createCtaLabel}** (or tell me here how you\u2019d like to start) to launch the first one!`,
      `No one has launched a public ${resourceSingular} for **${topicLabel}** yet \u2014 which means you get to pioneer it! Use **${createCtaLabel}** on the right, or tell me your goals here and we\u2019ll sketch the syllabus together.`,
      `I checked our active directory for **${topicLabel}** and came up empty on existing groups. I\u2019ve popped open the builder on the right so you can click **${createCtaLabel}** and shape a custom study plan.`,
      `It looks like **${topicLabel}** is fresh territory in our community ${resourcePlural}! Head over to the panel on the right and hit **${createCtaLabel}**, or reply here with what you want to cover first.`,
      `We don\u2019t have a live community ${resourceSingular} for **${topicLabel}** right now, so I\u2019ve set up the studio on the right for you. Click **${createCtaLabel}** to kick one off \u2014 or ask me to draft a learning roadmap here!`,
      `Zero public ${resourcePlural} matched **${topicLabel}** so far. Let\u2019s build one tailored to you: click **${createCtaLabel}** on the right canvas, or share your background here to get started.`,
      `I scanned our community ${resourcePlural} for **${topicLabel}**, and none are running yet. You can be the first \u2014 click **${createCtaLabel}** on the right or tell me what materials and goals you have in mind!`,
      `No active ${resourcePlural} matched **${topicLabel}** today, so I opened the studio canvas on the right. Hit **${createCtaLabel}** to design your own track, or chat with me here to brainstorm modules!`
    ];
    return pickDeterministic(zeroMatchTemplates, seed);
  }
  const studioOpenedTemplates = [
    `I\u2019ve opened the ${resourceSingular} studio on the right for **${topicLabel}**. Choose your starting point on the canvas or tell me what materials and goals you have in mind!`,
    `Your ${resourceSingular} studio for **${topicLabel}** is live on the right! Pick a starting path on the canvas, or tell me here how you\u2019d like to structure your learning.`,
    `We checked existing ${resourcePlural} for **${topicLabel}** and opened your builder workspace on the right. Select how you want to begin on the canvas, or chat with me here to shape your plan!`,
    `I\u2019ve set up the studio canvas on the right for **${topicLabel}**. You can bring your own sources, let us find materials, or ask me here to sketch an initial roadmap.`,
    `Ready to build your **${topicLabel}** ${resourceSingular}! Use the studio controls on the right to pick your starting point, or tell me about your background and timeline right here.`
  ];
  return pickDeterministic(studioOpenedTemplates, seed);
}
function hasUnansweredInitialUserPrompt(messages) {
  return messages.length > 0 && messages[0]?.role === "user" && (!messages[1] || messages[1].role === "user");
}
function resolveActivityAnchorMessageId(messages, showActivityBubble) {
  if (!showActivityBubble || messages.length === 0) return null;
  if (hasUnansweredInitialUserPrompt(messages)) {
    return messages[0].id;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") {
      return messages[i].id;
    }
  }
  return messages[messages.length - 1].id;
}
function isAnchoredBubbleAtConversationEnd(messages, showActivityBubble, anchorMessageId) {
  if (!showActivityBubble) return false;
  const latest = messages[messages.length - 1];
  return !anchorMessageId || latest?.id === anchorMessageId;
}
function createImplicitActionDetector(rules) {
  return (text, currentStage) => {
    const trimmed = text.trim();
    if (!trimmed) return null;
    for (const rule of rules) {
      if (rule.allowedStages && rule.allowedStages.length > 0) {
        if (currentStage === void 0 || !rule.allowedStages.includes(currentStage)) {
          continue;
        }
      }
      if ((rule.ignoreQuestions ?? true) && trimmed.endsWith("?")) {
        continue;
      }
      for (const pattern of rule.patterns) {
        if (pattern.test(trimmed)) {
          return typeof rule.action === "function" ? rule.action(trimmed) : rule.action;
        }
      }
    }
    return null;
  };
}
function resolveSplitCanvasLayout({
  stage,
  centeredStages = ["chat"],
  discoveryStage = "recommendations",
  discoveryStatus
}) {
  if (!stage) return "split";
  if (centeredStages.includes(stage)) return "centered";
  if (stage === discoveryStage && (!discoveryStatus || discoveryStatus === "queued" || discoveryStatus === "running")) {
    return "centered";
  }
  return "split";
}
function createStageSuggestions(map, maxSuggestions = 3) {
  return (stage, ctx) => {
    const entry = (stage ? map[stage] : void 0) ?? map.default;
    if (!entry) return [];
    const list = typeof entry === "function" ? entry(ctx) : entry;
    return list.slice(0, maxSuggestions);
  };
}

// src/runtime/repository.ts
import { createHash } from "node:crypto";
function canonicalize(val) {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(canonicalize);
  const sortedObj = {};
  for (const key of Object.keys(val).sort()) {
    sortedObj[key] = canonicalize(val[key]);
  }
  return sortedObj;
}
function computePayloadHash(payload) {
  const json = JSON.stringify(canonicalize(payload));
  return createHash("sha256").update(json).digest("hex");
}
function deterministicUuid(seed) {
  const hash = createHash("sha256").update(seed).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

// src/runtime/action.service.ts
function planActionCommit(input) {
  const startTime = Date.now();
  const envelope = actionEnvelopeSchema.parse(input.envelope);
  const actionType = typeof envelope.action?.type === "string" ? envelope.action.type : "action";
  input.telemetry?.onActionStart?.({
    workspaceId: envelope.workspaceId,
    actionId: envelope.actionId,
    actionType,
    timestamp: startTime
  });
  try {
    if (envelope.expectedRevision !== input.currentRevision) {
      throw new Error("STALE_WORKSPACE");
    }
    const entityVersions = new Map(envelope.entityVersions.map((item) => [item.id, item.version]));
    const result = input.plan(input.state, envelope.action, {
      actionId: envelope.actionId,
      workspaceId: envelope.workspaceId,
      expectedRevision: envelope.expectedRevision,
      currentRevision: input.currentRevision,
      entityVersions: input.entityVersions ?? entityVersions
    });
    const revision = input.currentRevision + 1;
    const receipt = changeReceiptSchema.parse({
      receiptId: crypto.randomUUID(),
      actionId: envelope.actionId,
      revision,
      summary: result.summary,
      changed: result.changed,
      undoable: result.undoable
    });
    input.telemetry?.onActionEnd?.({
      workspaceId: envelope.workspaceId,
      actionId: envelope.actionId,
      actionType,
      durationMs: Date.now() - startTime,
      success: true,
      revision
    });
    return { state: result.nextState, revision, receipt };
  } catch (err) {
    input.telemetry?.onActionEnd?.({
      workspaceId: envelope.workspaceId,
      actionId: envelope.actionId,
      actionType,
      durationMs: Date.now() - startTime,
      success: false,
      error: err
    });
    throw err;
  }
}
function planBatchActionCommit(input) {
  if (!Array.isArray(input.envelopes) || input.envelopes.length === 0) {
    return { state: input.state, revision: input.currentRevision, receipts: [] };
  }
  let currentState = input.state;
  let rev = input.currentRevision;
  const receipts = [];
  for (const rawEnvelope of input.envelopes) {
    const res = planActionCommit({
      state: currentState,
      currentRevision: rev,
      envelope: rawEnvelope,
      plan: input.plan,
      telemetry: input.telemetry
    });
    currentState = res.state;
    rev = res.revision;
    receipts.push(res.receipt);
  }
  return { state: currentState, revision: rev, receipts };
}

// src/runtime/handlers.ts
import { z as z2 } from "zod";
var createSchema = z2.strictObject({
  workspaceId: z2.string().uuid(),
  domainId: z2.string().min(1).max(80),
  bootstrap: z2.unknown()
});
var sendMessageSchema = z2.strictObject({
  id: z2.string().uuid(),
  parts: z2.array(
    z2.discriminatedUnion("type", [
      z2.strictObject({ type: z2.literal("text"), text: z2.string().trim().min(1).max(8e3) }),
      z2.strictObject({
        type: z2.literal("entity_ref"),
        entity: z2.strictObject({
          kind: z2.string().min(1).max(80),
          id: z2.string().min(1).max(200),
          version: z2.number().int().nonnegative()
        }),
        label: z2.string().max(300)
      })
    ])
  ).min(1).max(20)
});
var cancelRunSchema = z2.strictObject({
  reason: z2.string().max(500).optional()
});
var decideProposalSchema = z2.strictObject({
  decision: z2.enum(["accepted", "rejected"])
});
var ERROR_STATUS = {
  STALE_WORKSPACE: 409,
  STALE_ENTITY: 409,
  IDEMPOTENCY_MISMATCH: 409,
  WORKSPACE_NOT_FOUND: 404,
  WORKSPACE_OWNER_MISMATCH: 404,
  WORKSPACE_NOT_ACTIVE: 409,
  RUN_NOT_FOUND: 404,
  RUN_CANCELED: 409,
  FENCE_EXPIRED: 409,
  PROPOSAL_NOT_FOUND: 404,
  STALE_PROPOSAL: 409,
  PROPOSAL_EXPIRED: 410
};
function toErrorResult(err, correlationId = crypto.randomUUID()) {
  const code = err instanceof Error ? err.message : "INTERNAL";
  if (err instanceof z2.ZodError || err instanceof Error && err.name === "ZodError" && Array.isArray(err.issues)) {
    return {
      status: 400,
      body: { code: "INVALID_ACTION", message: "Invalid request", retryable: false, correlationId }
    };
  }
  const status = ERROR_STATUS[code];
  if (status) {
    return {
      status,
      body: {
        code: status === 404 ? "NOT_FOUND" : code === "STALE_WORKSPACE" || code === "STALE_ENTITY" ? "CONFLICT" : code,
        message: code,
        retryable: false,
        correlationId
      }
    };
  }
  if (/^[A-Z_]+$/.test(code)) {
    return {
      status: 422,
      body: { code: "INVALID_ACTION", message: code, retryable: false, correlationId }
    };
  }
  return {
    status: 500,
    body: { code: "INTERNAL", message: "Internal error", retryable: true, correlationId }
  };
}
function createInteractionHandlers(deps) {
  return {
    async createWorkspace(ownerId, input) {
      try {
        const body = createSchema.parse(input);
        const domain = deps.domains.get(body.domainId);
        if (!domain) {
          return {
            status: 400,
            body: { code: "INVALID_ACTION", message: "Unknown domain", retryable: false }
          };
        }
        const ws = await deps.repo.createWorkspace({
          id: body.workspaceId,
          ownerId,
          domainId: domain.id,
          domainVersion: domain.version,
          initialSnapshot: domain.initialState(body.bootstrap)
        });
        return {
          status: 201,
          body: {
            workspaceId: ws.id,
            revision: ws.revision,
            cursor: ws.sequence,
            snapshot: ws.snapshot
          }
        };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    async getWorkspace(ownerId, workspaceId) {
      try {
        const ws = await deps.repo.loadWorkspace({ workspaceId, ownerId });
        if (!ws) return toErrorResult(new Error("WORKSPACE_NOT_FOUND"));
        const messages = await deps.repo.listMessages({ workspaceId, ownerId, limit: 50 });
        return {
          status: 200,
          body: {
            workspaceId: ws.id,
            domainId: ws.domainId,
            revision: ws.revision,
            cursor: ws.sequence,
            snapshot: ws.snapshot,
            lifecycle: ws.lifecycle,
            messages
          }
        };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    /** User chat turn: durable + idempotent. Atomically accepts message and schedules run intent. */
    async sendMessage(ownerId, workspaceId, requestId, input) {
      try {
        const body = sendMessageSchema.parse(input);
        const { message, sequence, run } = await deps.repo.appendMessage({
          workspaceId,
          ownerId,
          id: body.id,
          role: "user",
          parts: body.parts,
          requestId
        });
        return { status: 202, body: { message, cursor: sequence, runId: run?.id } };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    async runAssistant(ownerId, workspaceId) {
      try {
        const run = await deps.repo.scheduleRun({ workspaceId, ownerId });
        if (deps.runAssistant) {
          return await deps.runAssistant(ownerId, workspaceId);
        }
        return { status: 200, body: { run } };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    async cancelRun(ownerId, workspaceId, runId, input) {
      try {
        const reason = input ? cancelRunSchema.parse(input).reason : void 0;
        const ok = await deps.repo.cancelRun({ runId, workspaceId, ownerId, reason });
        if (!ok) {
          return {
            status: 404,
            body: { code: "RUN_NOT_FOUND", message: "Run not found or already terminal", retryable: false }
          };
        }
        return { status: 200, body: { canceled: true } };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    async getActiveRun(ownerId, workspaceId) {
      try {
        const run = await deps.repo.getActiveRun({ workspaceId, ownerId });
        return { status: 200, body: { run } };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    async getRun(ownerId, workspaceId, runId) {
      try {
        const run = await deps.repo.getRun({ runId, workspaceId });
        if (!run) {
          return { status: 404, body: { code: "RUN_NOT_FOUND", message: "Run not found", retryable: false } };
        }
        return { status: 200, body: { run } };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    async decideProposal(ownerId, workspaceId, proposalId, input) {
      try {
        const { decision } = decideProposalSchema.parse(input);
        const proposal = await deps.repo.resolveProposal({
          proposalId,
          workspaceId,
          ownerId,
          decision,
          decisionActor: ownerId
        });
        return { status: 200, body: { proposal } };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    async listProposals(ownerId, workspaceId, state) {
      try {
        const proposals = await deps.repo.listProposals({ workspaceId, ownerId, state });
        return { status: 200, body: { proposals } };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    async listMessages(ownerId, workspaceId, beforeSequence) {
      try {
        return {
          status: 200,
          body: {
            messages: await deps.repo.listMessages({ workspaceId, ownerId, beforeSequence, limit: 50 })
          }
        };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    /** Single action path shared by UI and model tool dispatch. */
    async commitAction(ownerId, requestId, input) {
      try {
        const envelope = actionEnvelopeSchema.parse(input);
        const ws = await deps.repo.loadWorkspace({ workspaceId: envelope.workspaceId, ownerId });
        if (!ws) return toErrorResult(new Error("WORKSPACE_NOT_FOUND"));
        const domain = deps.domains.get(ws.domainId);
        if (!domain) return toErrorResult(new Error("UNKNOWN_DOMAIN"));
        const isSupported = domain.supportsVersion ? domain.supportsVersion(ws.domainVersion) : domain.version === ws.domainVersion;
        if (!isSupported) {
          return {
            status: 400,
            body: {
              code: "UNSUPPORTED_DOMAIN_VERSION",
              message: `Domain "${domain.id}" does not support workspace version ${ws.domainVersion} (supported: ${domain.version})`,
              retryable: false
            }
          };
        }
        const res = await deps.repo.commitAction({
          workspaceId: ws.id,
          ownerId,
          expectedRevision: envelope.expectedRevision,
          envelope,
          plan: domain.plan,
          requestId
        });
        return {
          status: 200,
          body: {
            revision: res.revision,
            cursor: res.sequence,
            receipt: res.receipt,
            snapshot: res.state
          }
        };
      } catch (e) {
        return toErrorResult(e);
      }
    },
    async getEvents(ownerId, workspaceId, after = 0) {
      try {
        const events = await deps.repo.queryEvents({ workspaceId, ownerId, afterSequence: after });
        return { status: 200, body: { events: events.map((event) => interactionEventSchema.parse({
          eventId: event.id,
          protocolVersion: event.protocolVersion,
          workspaceId: event.workspaceId,
          sequence: event.sequence,
          type: event.type,
          ...event.revision === null ? {} : { revision: event.revision },
          payload: event.payload
        })) } };
      } catch (e) {
        return toErrorResult(e);
      }
    }
  };
}

// src/runtime/runner.ts
var JOURNAL_ERROR_SYMBOL = /* @__PURE__ */ Symbol.for("interaction-builder.journal-error");
function markJournalInfrastructureError(err) {
  if (err && typeof err === "object") {
    try {
      Object.defineProperty(err, JOURNAL_ERROR_SYMBOL, { value: true, enumerable: false });
    } catch {
    }
  }
  return err;
}
function isJournalInfrastructureError(err) {
  return Boolean(err && typeof err === "object" && err[JOURNAL_ERROR_SYMBOL] === true);
}
var FATAL_RUN_ERROR_CODES = /* @__PURE__ */ new Set([
  "RUN_CANCELED",
  "RUN_ABORTED",
  "LEASE_LOST",
  "FENCE_EXPIRED",
  "DIVERGENT_REPLAY"
]);
function isFatalRunError(err, signal, depth = 0) {
  if (signal?.aborted) return true;
  if (isJournalInfrastructureError(err)) return true;
  if (!err || depth > 3) return false;
  const name = err instanceof Error ? err.name : typeof err?.name === "string" ? err.name : "";
  if (name === "AbortError") return true;
  const code = typeof err?.code === "string" ? err.code : "";
  if (code && FATAL_RUN_ERROR_CODES.has(code)) return true;
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (message && (FATAL_RUN_ERROR_CODES.has(message) || message.startsWith("DIVERGENT_REPLAY"))) {
    return true;
  }
  if (typeof err === "object" && "cause" in err) {
    const cause = err.cause;
    if (cause && cause !== err) {
      return isFatalRunError(cause, signal, depth + 1);
    }
  }
  return false;
}
function isStructuredToolFailure(value) {
  if (!value || typeof value !== "object") return false;
  const record = value;
  return record.ok === false || record.success === false || record.isError === true;
}
function describeToolFailure(err) {
  const rawCode = typeof err?.code === "string" ? err.code : "";
  const rawMessage = err instanceof Error ? err.message : typeof err === "string" ? err : "Tool execution failed";
  const isZod = err instanceof Error && (err.name === "ZodError" || Array.isArray(err.issues));
  const code = rawCode || (isZod ? "VALIDATION_ERROR" : /^[A-Z][A-Z0-9_]+$/.test(rawMessage) ? rawMessage : "TOOL_EXECUTION_ERROR");
  const message = rawMessage || code;
  const reason = /^[A-Z][A-Z0-9_]+$/.test(message) ? `Action could not be completed (${code}).` : message;
  return { code, reason, message };
}
function toStructuredToolError(toolName, err) {
  const { code, reason, message } = describeToolFailure(err);
  return {
    ok: false,
    success: false,
    isError: true,
    toolName,
    code,
    error: message,
    message,
    reason
  };
}
async function runAssistantTurn(opts) {
  if (opts.signal?.aborted) throw new Error("RUN_ABORTED");
  const { workspaceId, ownerId, repo, domain, model, runId, leaseToken } = opts;
  const turnStartTime = Date.now();
  if (runId && opts.telemetry) {
    opts.telemetry.onTurnStart?.({
      workspaceId,
      runId,
      timestamp: turnStartTime
    });
  }
  const ws = opts.initialWorkspace && opts.initialWorkspace.id === workspaceId && opts.initialWorkspace.ownerId === ownerId ? opts.initialWorkspace : await repo.loadWorkspace({ workspaceId, ownerId });
  if (!ws) throw new Error("WORKSPACE_NOT_FOUND");
  if (ws.lifecycle !== "active") throw new Error("WORKSPACE_NOT_ACTIVE");
  if (ws.domainId !== domain.id) throw new Error(`DOMAIN_MISMATCH: Workspace domain is "${ws.domainId}" but runner domain is "${domain.id}"`);
  const isDomainVersionSupported = domain.supportsVersion ? domain.supportsVersion(ws.domainVersion) : domain.version === ws.domainVersion;
  if (!isDomainVersionSupported) {
    throw new Error(`UNSUPPORTED_DOMAIN_VERSION: Workspace domain version ${ws.domainVersion} is not supported by runner for domain "${domain.id}" (supported: ${domain.version})`);
  }
  let observedRevision = opts.observedRevision ?? ws.revision;
  let triggeringMessageId = opts.triggeringMessageId ?? null;
  if (runId && (opts.triggeringMessageId === void 0 || opts.observedRevision === void 0)) {
    const run = await repo.getRun({ runId, workspaceId });
    if (run) {
      if (run.status === "canceled") throw new Error("RUN_CANCELED");
      observedRevision = run.observedRevision;
      triggeringMessageId = run.triggeringMessageId;
    }
  }
  let history;
  if (triggeringMessageId) {
    let page = await repo.listMessages({ workspaceId, ownerId, limit: 100 });
    let trigger = page.find((message) => message.id === triggeringMessageId);
    while (!trigger && page.length === 100) {
      page = await repo.listMessages({ workspaceId, ownerId, beforeSequence: page[0].sequence, limit: 100 });
      trigger = page.find((message) => message.id === triggeringMessageId);
    }
    if (!trigger) throw new Error("TRIGGERING_MESSAGE_NOT_FOUND");
    const eligible = page.filter((m) => m.sequence <= trigger.sequence);
    if (eligible.length >= Math.min(20, page.length)) {
      history = eligible.slice(-20);
    } else {
      history = await repo.listMessages({ workspaceId, ownerId, beforeSequence: trigger.sequence + 1, limit: 20 });
    }
  } else {
    history = await repo.listMessages({ workspaceId, ownerId, limit: 20 });
  }
  if (history.length === 0) {
    return { success: true, assistantMessageId: null, text: "", stepsCount: 0, runId };
  }
  const modelMessages = [];
  for (const m of history) {
    let content = "";
    for (const part of m.parts) {
      if (part.type === "text" && part.text) {
        content += (content ? "\n" : "") + part.text;
      } else if (part.type === "entity_ref" && part.entity) {
        content += (content ? "\n" : "") + `[Selected entity: ${part.label ?? part.entity.id} (${part.entity.kind} id=${part.entity.id})]`;
      }
    }
    if (content.trim()) {
      if (m.role === "user") {
        modelMessages.push({ role: "user", content });
      } else if (m.role === "assistant") {
        modelMessages.push({ role: "assistant", content });
      }
    }
  }
  if (modelMessages.length === 0 || modelMessages[modelMessages.length - 1]?.role !== "user") {
    return { success: true, assistantMessageId: null, text: "", stepsCount: 0, runId };
  }
  const defaultSystem = `You are an AI assistant collaborating with the user on this workspace.
Current workspace state:
${JSON.stringify(ws.snapshot, null, 2)}
Revision: ${observedRevision}

Instructions:
1. When the user asks for changes, call the provided tools to update the workspace.
2. Every tool call directly modifies the live workspace for the user.
3. Be concise and clear in your responses.`;
  const system = opts.systemPrompt ?? defaultSystem;
  const journaledSteps = runId ? await repo.listSteps({ runId }) : [];
  let toolInvocationIndex = 0;
  let hadToolFailure = false;
  let completedToolCount = 0;
  const completedToolSummaries = [];
  const recordCompletedToolOutput = (out) => {
    completedToolCount += 1;
    if (out && typeof out === "object" && typeof out.summary === "string") {
      const summary = out.summary.trim();
      if (summary) completedToolSummaries.push(summary);
    }
  };
  const onToolStep = async (toolName, inputPayload, actionFn) => {
    if (opts.signal?.aborted) throw new Error("RUN_ABORTED");
    toolInvocationIndex += 1;
    const currentOrdinal = toolInvocationIndex;
    const inputHash = computePayloadHash(inputPayload);
    const requestId = runId ? `step:${runId}:${currentOrdinal}` : void 0;
    const existing = journaledSteps.find((s) => s.ordinal === currentOrdinal && s.kind === "tool_call");
    if (existing) {
      if (existing.toolName !== toolName) {
        throw new Error(
          `DIVERGENT_REPLAY: Expected tool ${existing.toolName} at ordinal ${currentOrdinal}, received ${toolName}`
        );
      }
      if (existing.inputHash && existing.inputHash !== inputHash) {
        throw new Error(
          `DIVERGENT_REPLAY: Input hash mismatch for tool ${toolName} at ordinal ${currentOrdinal}`
        );
      }
      if (existing.state === "completed") {
        if (isStructuredToolFailure(existing.result)) {
          hadToolFailure = true;
        } else {
          recordCompletedToolOutput(existing.result);
        }
        return existing.result;
      }
    }
    if (runId && leaseToken && !existing) {
      try {
        await repo.recordStep({
          runId,
          leaseToken,
          ordinal: currentOrdinal,
          kind: "tool_call",
          toolName,
          inputHash,
          inputPayload,
          state: "started",
          effectKey: requestId
        });
      } catch (journalErr) {
        throw markJournalInfrastructureError(journalErr);
      }
    }
    let res;
    try {
      res = await actionFn({ ordinal: currentOrdinal, requestId: requestId ?? "" });
    } catch (err) {
      if (isFatalRunError(err, opts.signal)) {
        if (runId && leaseToken) {
          try {
            await repo.recordStep({
              runId,
              leaseToken,
              ordinal: currentOrdinal,
              kind: "tool_call",
              toolName,
              inputHash,
              inputPayload,
              state: "failed",
              error: err.message ?? String(err),
              effectKey: requestId
            });
          } catch {
          }
        }
        throw err;
      }
      hadToolFailure = true;
      const structuredError = toStructuredToolError(toolName, err);
      if (runId && leaseToken) {
        try {
          await repo.recordStep({
            runId,
            leaseToken,
            ordinal: currentOrdinal,
            kind: "tool_call",
            toolName,
            inputHash,
            inputPayload,
            state: "failed",
            result: structuredError,
            error: structuredError.error,
            effectKey: requestId
          });
        } catch (journalErr) {
          throw markJournalInfrastructureError(journalErr);
        }
      }
      throw err;
    }
    if (isStructuredToolFailure(res)) {
      hadToolFailure = true;
    } else {
      recordCompletedToolOutput(res);
    }
    if (runId && leaseToken) {
      try {
        await repo.recordStep({
          runId,
          leaseToken,
          ordinal: currentOrdinal,
          kind: "tool_call",
          toolName,
          inputHash,
          inputPayload,
          state: "completed",
          result: res,
          effectKey: requestId
        });
      } catch (journalErr) {
        throw markJournalInfrastructureError(journalErr);
      }
    }
    return res;
  };
  const runFence = runId && leaseToken ? { runId, leaseToken } : void 0;
  const rawTools = opts.createTools({
    workspaceId,
    ownerId,
    repo,
    domain,
    observedRevision,
    runFence,
    onToolStep
  });
  const tools = {};
  for (const [toolName, toolDef] of Object.entries(rawTools)) {
    if (toolDef && typeof toolDef.execute === "function") {
      const origExecute = toolDef.execute;
      tools[toolName] = {
        ...toolDef,
        execute: async (...args) => {
          if (opts.signal?.aborted) throw new Error("RUN_ABORTED");
          const invocationsBefore = toolInvocationIndex;
          try {
            const out = await origExecute(...args);
            if (isStructuredToolFailure(out)) {
              hadToolFailure = true;
            } else if (toolInvocationIndex === invocationsBefore) {
              recordCompletedToolOutput(out);
            }
            return out;
          } catch (err) {
            if (isFatalRunError(err, opts.signal)) {
              throw err;
            }
            hadToolFailure = true;
            return toStructuredToolError(toolName, err);
          }
        }
      };
    } else {
      tools[toolName] = toolDef;
    }
  }
  if (runId && leaseToken) {
    await repo.recordStep({
      runId,
      leaseToken,
      ordinal: 0,
      kind: "model_call",
      state: "started"
    });
  }
  if (!model || typeof model.executeTurn !== "function") {
    throw new Error(
      "MODEL_ADAPTER_REQUIRED: model must implement InteractionModelAdapter. Wrap LanguageModel using createAiSdkModelAdapter."
    );
  }
  let result;
  try {
    result = await model.executeTurn({
      systemPrompt: system,
      messages: modelMessages,
      tools,
      maxSteps: opts.maxSteps
    });
    if (opts.signal?.aborted) throw new Error("RUN_ABORTED");
    if (runId && leaseToken) {
      await repo.recordStep({
        runId,
        leaseToken,
        ordinal: 0,
        kind: "model_call",
        state: "completed",
        result: { text: result.text, stepsCount: result.stepsCount, usage: result.usage }
      });
    }
  } catch (err) {
    if (runId && opts.telemetry) {
      opts.telemetry.onTurnEnd?.({
        workspaceId,
        runId,
        durationMs: Date.now() - turnStartTime,
        success: false,
        error: err
      });
    }
    if (runId && leaseToken) {
      try {
        await repo.recordStep({
          runId,
          leaseToken,
          ordinal: 0,
          kind: "model_call",
          state: "failed",
          error: err.message ?? String(err)
        });
      } catch {
      }
    }
    throw err;
  }
  if (opts.signal?.aborted) throw new Error("RUN_ABORTED");
  if (runId && leaseToken) {
    const currentRun = await repo.getRun({ runId, workspaceId });
    if (currentRun?.status === "canceled") throw new Error("RUN_CANCELED");
  }
  const anyToolFailed = hadToolFailure || Boolean(result.hadToolError);
  let responseText = result.text.trim();
  if (!responseText) {
    if (anyToolFailed) {
      responseText = completedToolCount > 0 ? "I applied part of your request, but ran into an issue finishing the rest. Please try again or tell me what to adjust." : "I ran into an issue applying that change and couldn't finish. Please try again or tell me what you'd like to adjust.";
    } else if (completedToolCount > 0) {
      const summary = completedToolSummaries.join(" ").trim();
      responseText = summary ? `Done. ${summary}` : "Done. Updated your workspace.";
    } else {
      responseText = "I couldn't put together a reply just now. Please try again or tell me how you'd like to proceed.";
    }
  }
  const assistantMessageId = crypto.randomUUID();
  await repo.appendMessage({
    workspaceId,
    ownerId,
    id: assistantMessageId,
    role: "assistant",
    parts: [{ type: "text", text: responseText }],
    runId: runId ?? null
  });
  if (runId && opts.telemetry) {
    opts.telemetry.onTurnEnd?.({
      workspaceId,
      runId,
      durationMs: Date.now() - turnStartTime,
      success: true,
      stepsCount: result.stepsCount
    });
  }
  return {
    success: true,
    assistantMessageId,
    text: responseText,
    stepsCount: result.stepsCount,
    usage: result.usage,
    runId
  };
}

// src/runtime/memory.repository.ts
var MemoryInteractionRepository = class {
  workspaces = /* @__PURE__ */ new Map();
  events = /* @__PURE__ */ new Map();
  outbox = /* @__PURE__ */ new Map();
  requests = /* @__PURE__ */ new Map();
  messages = /* @__PURE__ */ new Map();
  runs = /* @__PURE__ */ new Map();
  steps = /* @__PURE__ */ new Map();
  proposals = /* @__PURE__ */ new Map();
  async appendMessage(input) {
    const ws = this.workspaces.get(input.workspaceId);
    if (!ws || ws.ownerId !== input.ownerId) throw new Error("WORKSPACE_NOT_FOUND");
    const scheduleAssistant = input.scheduleAssistant !== false && input.scheduleRun !== false;
    const payload = {
      id: input.id,
      role: input.role,
      parts: input.parts,
      runId: input.runId ?? null,
      ...!scheduleAssistant ? { scheduleAssistant: false } : {}
    };
    let key = null;
    if (input.requestId) {
      key = `${input.workspaceId}:${input.ownerId}:appendMessage:${input.requestId}`;
      const prior = this.requests.get(key);
      if (prior) {
        if (prior.payloadHash !== computePayloadHash(payload)) throw new Error("IDEMPOTENCY_MISMATCH");
        return structuredClone(prior.response);
      }
    }
    const sequence = ws.sequence + 1;
    ws.sequence = sequence;
    ws.updatedAt = /* @__PURE__ */ new Date();
    const message = {
      id: input.id,
      workspaceId: input.workspaceId,
      role: input.role,
      parts: structuredClone(input.parts),
      sequence,
      runId: input.runId ?? null,
      createdAt: /* @__PURE__ */ new Date()
    };
    const list = this.messages.get(input.workspaceId) ?? [];
    list.push(message);
    this.messages.set(input.workspaceId, list);
    const events = this.events.get(input.workspaceId) ?? [];
    events.push({
      id: crypto.randomUUID(),
      workspaceId: input.workspaceId,
      sequence,
      protocolVersion: 1,
      type: "message.accepted",
      revision: null,
      payload: { message: structuredClone(message) },
      createdAt: /* @__PURE__ */ new Date()
    });
    let scheduledRun;
    if (!scheduleAssistant && input.role === "user") {
      this.requests.set(`${input.workspaceId}:${input.ownerId}:assistantSchedulingSuppressed:${input.id}`, {
        id: crypto.randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.ownerId,
        operation: "assistantSchedulingSuppressed",
        requestId: input.id,
        payloadHash: computePayloadHash({ messageId: input.id }),
        response: { messageId: input.id },
        createdAt: /* @__PURE__ */ new Date()
      });
    }
    if (scheduleAssistant && input.role === "user") {
      const active = Array.from(this.runs.values()).find(
        (r) => r.workspaceId === input.workspaceId && (r.status === "queued" || r.status === "running")
      );
      if (active) {
        scheduledRun = structuredClone(active);
      } else {
        const runId = crypto.randomUUID();
        const runRecord = {
          id: runId,
          workspaceId: input.workspaceId,
          triggeringMessageId: input.id,
          status: "queued",
          contextEpoch: ws.contextEpoch,
          observedRevision: ws.revision,
          cursor: sequence,
          fence: 0,
          leaseOwner: null,
          leaseToken: null,
          leaseUntil: null,
          deadline: null,
          budgetReservation: null,
          budgetActual: null,
          error: null,
          createdAt: /* @__PURE__ */ new Date(),
          updatedAt: /* @__PURE__ */ new Date()
        };
        this.runs.set(runId, runRecord);
        this.outbox.set(`run:${runId}`, {
          id: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          kind: "assistant_run",
          payload: { runId, workspaceId: input.workspaceId },
          dedupKey: `run:${runId}`,
          status: "pending",
          attempts: 0,
          dueAt: /* @__PURE__ */ new Date(),
          leaseOwner: null,
          leaseToken: null,
          leaseUntil: null,
          deliveredAt: null,
          createdAt: /* @__PURE__ */ new Date(),
          updatedAt: /* @__PURE__ */ new Date()
        });
        scheduledRun = structuredClone(runRecord);
      }
    }
    this.events.set(input.workspaceId, events);
    const result = { message: structuredClone(message), sequence, run: scheduledRun };
    if (key) {
      this.requests.set(key, {
        id: crypto.randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.ownerId,
        operation: "appendMessage",
        requestId: input.requestId,
        payloadHash: computePayloadHash(payload),
        response: structuredClone(result),
        createdAt: /* @__PURE__ */ new Date()
      });
    }
    return result;
  }
  async listMessages(p) {
    const ws = this.workspaces.get(p.workspaceId);
    if (!ws || ws.ownerId !== p.ownerId) throw new Error("WORKSPACE_NOT_FOUND");
    const all = (this.messages.get(p.workspaceId) ?? []).filter((m) => p.beforeSequence === void 0 || m.sequence < p.beforeSequence);
    return all.slice(-(p.limit ?? 50)).map((m) => structuredClone(m));
  }
  async createWorkspace(params) {
    const existing = this.workspaces.get(params.id);
    if (existing) {
      if (existing.ownerId !== params.ownerId) {
        throw new Error("WORKSPACE_OWNER_MISMATCH");
      }
      return structuredClone(existing);
    }
    const now = /* @__PURE__ */ new Date();
    const record = {
      id: params.id,
      ownerId: params.ownerId,
      domainId: params.domainId,
      domainVersion: params.domainVersion,
      snapshot: structuredClone(params.initialSnapshot),
      revision: 0,
      contextEpoch: 0,
      sequence: 0,
      lifecycle: "active",
      createdAt: now,
      updatedAt: now
    };
    this.workspaces.set(params.id, record);
    this.events.set(params.id, []);
    return structuredClone(record);
  }
  async loadWorkspace(params) {
    const workspace = this.workspaces.get(params.workspaceId);
    if (!workspace || workspace.ownerId !== params.ownerId) {
      return null;
    }
    return structuredClone(workspace);
  }
  async commitAction(input) {
    let payloadHash = null;
    let requestKey = null;
    if (input.requestId) {
      payloadHash = computePayloadHash(input.envelope);
      requestKey = `${input.workspaceId}:${input.ownerId}:commitAction:${input.requestId}`;
      const existingRequest = this.requests.get(requestKey);
      if (existingRequest) {
        if (existingRequest.payloadHash !== payloadHash) {
          throw new Error("IDEMPOTENCY_MISMATCH");
        }
        return structuredClone(existingRequest.response);
      }
    }
    const workspace = this.workspaces.get(input.workspaceId);
    if (!workspace || workspace.ownerId !== input.ownerId) {
      throw new Error("WORKSPACE_NOT_FOUND");
    }
    if (workspace.lifecycle !== "active") {
      throw new Error("WORKSPACE_NOT_ACTIVE");
    }
    if (input.runFence) {
      const run = this.runs.get(input.runFence.runId);
      if (!run || run.status === "canceled") throw new Error("RUN_CANCELED");
      if (run.leaseToken !== input.runFence.leaseToken) throw new Error("FENCE_EXPIRED");
      if (run.leaseUntil && run.leaseUntil < /* @__PURE__ */ new Date()) throw new Error("FENCE_EXPIRED");
    }
    if (workspace.revision !== input.expectedRevision) {
      throw new Error("STALE_WORKSPACE");
    }
    const commitResult = planActionCommit({
      state: workspace.snapshot,
      currentRevision: workspace.revision,
      envelope: input.envelope,
      plan: input.plan
    });
    const nextSequence = workspace.sequence + 1;
    const now = /* @__PURE__ */ new Date();
    workspace.snapshot = structuredClone(commitResult.state);
    workspace.revision = commitResult.revision;
    workspace.contextEpoch += 1;
    workspace.sequence = nextSequence;
    workspace.updatedAt = now;
    const eventRecord = {
      id: crypto.randomUUID(),
      workspaceId: input.workspaceId,
      sequence: nextSequence,
      protocolVersion: 1,
      type: "workspace.committed",
      revision: commitResult.revision,
      payload: {
        receipt: commitResult.receipt,
        snapshot: structuredClone(commitResult.state)
      },
      createdAt: now
    };
    const eventList = this.events.get(input.workspaceId) ?? [];
    eventList.push(eventRecord);
    this.events.set(input.workspaceId, eventList);
    if (input.outboxItems) {
      for (const item of input.outboxItems) {
        if (this.outbox.has(item.dedupKey)) continue;
        const outboxRecord = {
          id: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          kind: item.kind,
          payload: structuredClone(item.payload),
          dedupKey: item.dedupKey,
          status: "pending",
          attempts: 0,
          dueAt: now,
          leaseOwner: null,
          leaseToken: null,
          leaseUntil: null,
          deliveredAt: null,
          createdAt: now,
          updatedAt: now
        };
        this.outbox.set(item.dedupKey, outboxRecord);
      }
    }
    const successResponse = {
      state: structuredClone(commitResult.state),
      revision: commitResult.revision,
      sequence: nextSequence,
      receipt: commitResult.receipt
    };
    if (requestKey && payloadHash) {
      this.requests.set(requestKey, {
        id: crypto.randomUUID(),
        workspaceId: input.workspaceId,
        actorId: input.ownerId,
        operation: "commitAction",
        requestId: input.requestId,
        payloadHash,
        response: structuredClone(successResponse),
        createdAt: /* @__PURE__ */ new Date()
      });
    }
    return successResponse;
  }
  async queryEvents(params) {
    const workspace = this.workspaces.get(params.workspaceId);
    if (!workspace || workspace.ownerId !== params.ownerId) {
      throw new Error("WORKSPACE_NOT_FOUND");
    }
    const after = params.afterSequence ?? 0;
    const limit = params.limit ?? 100;
    const all = this.events.get(params.workspaceId) ?? [];
    return all.filter((event) => event.sequence > after).slice(0, limit).map((event) => structuredClone(event));
  }
  async claimOutbox(options) {
    const now = options.now ?? /* @__PURE__ */ new Date();
    const limit = options.limit ?? 50;
    const claimed = [];
    for (const record of this.outbox.values()) {
      if (claimed.length >= limit) break;
      const isDue = record.dueAt <= now;
      const isPending = record.status === "pending";
      const isExpiredLease = record.status === "delivering" && record.leaseUntil !== null && record.leaseUntil < now;
      if (isDue && (isPending || isExpiredLease)) {
        record.status = "delivering";
        record.leaseOwner = options.leaseOwner;
        record.leaseToken = options.leaseToken;
        record.leaseUntil = new Date(now.getTime() + options.leaseDurationMs);
        record.attempts += 1;
        record.updatedAt = now;
        claimed.push(structuredClone(record));
      }
    }
    return claimed;
  }
  async ackOutbox(params) {
    const now = params.now ?? /* @__PURE__ */ new Date();
    const idSet = new Set(params.ids);
    let ackedCount = 0;
    for (const record of this.outbox.values()) {
      if (idSet.has(record.id) && record.status === "delivering" && record.leaseToken === params.leaseToken) {
        record.status = "delivered";
        record.deliveredAt = now;
        record.leaseOwner = null;
        record.leaseToken = null;
        record.leaseUntil = null;
        record.updatedAt = now;
        ackedCount += 1;
      }
    }
    return ackedCount;
  }
  async failOutbox(params) {
    const now = params.now ?? /* @__PURE__ */ new Date();
    for (const record of this.outbox.values()) {
      if (record.id === params.id && record.status === "delivering" && record.leaseToken === params.leaseToken) {
        const backoff = params.retryInMs ?? 5e3 * Math.pow(2, record.attempts);
        record.status = "pending";
        record.dueAt = new Date(now.getTime() + backoff);
        record.leaseOwner = null;
        record.leaseToken = null;
        record.leaseUntil = null;
        record.updatedAt = now;
        return true;
      }
    }
    return false;
  }
  /** Assistant Runs Lifecycle */
  async scheduleRun(params) {
    const ws = this.workspaces.get(params.workspaceId);
    if (!ws || ws.ownerId !== params.ownerId) throw new Error("WORKSPACE_NOT_FOUND");
    const active = Array.from(this.runs.values()).find(
      (r) => r.workspaceId === params.workspaceId && (r.status === "queued" || r.status === "running")
    );
    if (active) return structuredClone(active);
    const runId = params.runId ?? crypto.randomUUID();
    const runRecord = {
      id: runId,
      workspaceId: params.workspaceId,
      triggeringMessageId: params.triggeringMessageId ?? null,
      status: "queued",
      contextEpoch: ws.contextEpoch,
      observedRevision: params.observedRevision ?? ws.revision,
      cursor: ws.sequence,
      fence: 0,
      leaseOwner: null,
      leaseToken: null,
      leaseUntil: null,
      deadline: null,
      budgetReservation: params.budgetReservation ?? null,
      budgetActual: null,
      error: null,
      createdAt: /* @__PURE__ */ new Date(),
      updatedAt: /* @__PURE__ */ new Date()
    };
    this.runs.set(runId, runRecord);
    this.outbox.set(`run:${runId}`, {
      id: crypto.randomUUID(),
      workspaceId: params.workspaceId,
      kind: "assistant_run",
      payload: { runId, workspaceId: params.workspaceId },
      dedupKey: `run:${runId}`,
      status: "pending",
      attempts: 0,
      dueAt: /* @__PURE__ */ new Date(),
      leaseOwner: null,
      leaseToken: null,
      leaseUntil: null,
      deliveredAt: null,
      createdAt: /* @__PURE__ */ new Date(),
      updatedAt: /* @__PURE__ */ new Date()
    });
    const events = this.events.get(params.workspaceId) ?? [];
    events.push({
      id: crypto.randomUUID(),
      workspaceId: params.workspaceId,
      sequence: ws.sequence + 1,
      protocolVersion: 1,
      type: "run.changed",
      revision: null,
      payload: { run: structuredClone(runRecord) },
      createdAt: /* @__PURE__ */ new Date()
    });
    ws.sequence += 1;
    this.events.set(params.workspaceId, events);
    return structuredClone(runRecord);
  }
  async claimRun(params) {
    const now = params.now ?? /* @__PURE__ */ new Date();
    for (const run of this.runs.values()) {
      if (params.workspaceId && run.workspaceId !== params.workspaceId) continue;
      const ws = this.workspaces.get(run.workspaceId);
      if (params.supportedDomainIds && ws && !params.supportedDomainIds.includes(ws.domainId)) continue;
      if (params.supportedDomainVersions && ws && !params.supportedDomainVersions.includes(ws.domainVersion)) continue;
      const isQueued = run.status === "queued";
      const isExpiredRunning = run.status === "running" && run.leaseUntil !== null && run.leaseUntil < now;
      if (isQueued || isExpiredRunning) {
        run.status = "running";
        run.leaseOwner = params.leaseOwner;
        run.leaseToken = params.leaseToken;
        run.leaseUntil = new Date(now.getTime() + params.leaseDurationMs);
        run.fence += 1;
        run.updatedAt = now;
        const events = this.events.get(run.workspaceId) ?? [];
        events.push({
          id: crypto.randomUUID(),
          workspaceId: run.workspaceId,
          sequence: (this.workspaces.get(run.workspaceId)?.sequence ?? 0) + 1,
          protocolVersion: 1,
          type: "run.changed",
          revision: null,
          payload: { run: structuredClone(run) },
          createdAt: now
        });
        return structuredClone(run);
      }
    }
    return null;
  }
  async heartbeatRun(params) {
    const now = params.now ?? /* @__PURE__ */ new Date();
    const run = this.runs.get(params.runId);
    if (!run || run.leaseToken !== params.leaseToken || run.status !== "running") return false;
    run.leaseUntil = new Date(now.getTime() + params.leaseDurationMs);
    run.updatedAt = now;
    return true;
  }
  async cancelRun(params) {
    const now = params.now ?? /* @__PURE__ */ new Date();
    const ws = this.workspaces.get(params.workspaceId);
    if (!ws || ws.ownerId !== params.ownerId) throw new Error("WORKSPACE_NOT_FOUND");
    const run = this.runs.get(params.runId);
    if (!run || run.workspaceId !== params.workspaceId) return false;
    if (run.status === "completed" || run.status === "failed" || run.status === "canceled") return false;
    run.status = "canceled";
    run.fence += 1;
    run.error = params.reason ?? "Canceled by user";
    run.updatedAt = now;
    const events = this.events.get(params.workspaceId) ?? [];
    events.push({
      id: crypto.randomUUID(),
      workspaceId: params.workspaceId,
      sequence: ws.sequence + 1,
      protocolVersion: 1,
      type: "run.changed",
      revision: null,
      payload: { run: structuredClone(run) },
      createdAt: now
    });
    ws.sequence += 1;
    return true;
  }
  async completeRun(params) {
    const now = params.now ?? /* @__PURE__ */ new Date();
    const run = this.runs.get(params.runId);
    if (!run || run.leaseToken !== params.leaseToken || run.status !== "running") return false;
    run.status = "completed";
    run.leaseOwner = null;
    run.leaseToken = null;
    run.leaseUntil = null;
    if (params.budgetActual) run.budgetActual = structuredClone(params.budgetActual);
    run.updatedAt = now;
    const ws = this.workspaces.get(run.workspaceId);
    if (ws) {
      const events = this.events.get(run.workspaceId) ?? [];
      events.push({
        id: crypto.randomUUID(),
        workspaceId: run.workspaceId,
        sequence: ws.sequence + 1,
        protocolVersion: 1,
        type: "run.changed",
        revision: null,
        payload: { run: structuredClone(run), assistantMessageId: params.assistantMessageId ?? null },
        createdAt: now
      });
      ws.sequence += 1;
    }
    return true;
  }
  async failRun(params) {
    const now = params.now ?? /* @__PURE__ */ new Date();
    const run = this.runs.get(params.runId);
    if (!run || run.leaseToken !== params.leaseToken || run.status !== "running") return false;
    run.status = "failed";
    run.error = params.error;
    run.leaseOwner = null;
    run.leaseToken = null;
    run.leaseUntil = null;
    if (params.budgetActual) run.budgetActual = structuredClone(params.budgetActual);
    run.updatedAt = now;
    const ws = this.workspaces.get(run.workspaceId);
    if (ws) {
      const events = this.events.get(run.workspaceId) ?? [];
      events.push({
        id: crypto.randomUUID(),
        workspaceId: run.workspaceId,
        sequence: ws.sequence + 1,
        protocolVersion: 1,
        type: "run.changed",
        revision: null,
        payload: { run: structuredClone(run), error: params.error },
        createdAt: now
      });
      ws.sequence += 1;
    }
    return true;
  }
  async getRun(params) {
    const run = this.runs.get(params.runId);
    if (!run) return null;
    if (params.workspaceId && run.workspaceId !== params.workspaceId) return null;
    return structuredClone(run);
  }
  async getActiveRun(params) {
    const ws = this.workspaces.get(params.workspaceId);
    if (!ws || ws.ownerId !== params.ownerId) throw new Error("WORKSPACE_NOT_FOUND");
    const run = Array.from(this.runs.values()).find(
      (r) => r.workspaceId === params.workspaceId && (r.status === "queued" || r.status === "running")
    );
    return run ? structuredClone(run) : null;
  }
  /** Execution Journal (Steps) */
  async recordStep(params) {
    const run = this.runs.get(params.runId);
    if (!run || run.leaseToken !== params.leaseToken) throw new Error("FENCE_EXPIRED");
    const steps = this.steps.get(params.runId) ?? [];
    const existingIdx = steps.findIndex((s) => s.ordinal === params.ordinal);
    if (existingIdx !== -1) {
      const existing = steps[existingIdx];
      if (existing.state === "completed" && params.state !== "completed") {
        return structuredClone(existing);
      }
      existing.state = params.state;
      if (params.result !== void 0) existing.result = structuredClone(params.result);
      if (params.error !== void 0) existing.error = params.error;
      existing.updatedAt = /* @__PURE__ */ new Date();
      return structuredClone(existing);
    }
    const stepRecord = {
      id: crypto.randomUUID(),
      runId: params.runId,
      ordinal: params.ordinal,
      kind: params.kind,
      toolName: params.toolName ?? null,
      inputHash: params.inputPayload ? computePayloadHash(params.inputPayload) : null,
      inputPayload: params.inputPayload ? structuredClone(params.inputPayload) : null,
      state: params.state,
      result: params.result ? structuredClone(params.result) : null,
      error: params.error ?? null,
      effectKey: params.effectKey ?? null,
      createdAt: /* @__PURE__ */ new Date(),
      updatedAt: /* @__PURE__ */ new Date()
    };
    steps.push(stepRecord);
    this.steps.set(params.runId, steps);
    return structuredClone(stepRecord);
  }
  async listSteps(params) {
    const steps = this.steps.get(params.runId) ?? [];
    return steps.sort((a, b) => a.ordinal - b.ordinal).map((s) => structuredClone(s));
  }
  /** Proposals Lifecycle */
  async createProposal(params) {
    const ws = this.workspaces.get(params.workspaceId);
    if (!ws || ws.ownerId !== params.ownerId) throw new Error("WORKSPACE_NOT_FOUND");
    const proposalId = params.id ?? crypto.randomUUID();
    const proposal = {
      id: proposalId,
      workspaceId: params.workspaceId,
      actionPayload: structuredClone(params.actionPayload),
      readSet: params.readSet ? structuredClone(params.readSet) : null,
      summary: params.summary,
      state: "pending",
      expiresAt: params.expiresAt ?? null,
      decisionActor: null,
      createdAt: /* @__PURE__ */ new Date(),
      updatedAt: /* @__PURE__ */ new Date()
    };
    this.proposals.set(proposalId, proposal);
    return structuredClone(proposal);
  }
  async resolveProposal(params) {
    const ws = this.workspaces.get(params.workspaceId);
    if (!ws || ws.ownerId !== params.ownerId) throw new Error("WORKSPACE_NOT_FOUND");
    const proposal = this.proposals.get(params.proposalId);
    if (!proposal || proposal.workspaceId !== params.workspaceId) throw new Error("PROPOSAL_NOT_FOUND");
    if (proposal.state !== "pending") throw new Error("STALE_PROPOSAL");
    if (proposal.expiresAt && proposal.expiresAt < /* @__PURE__ */ new Date()) {
      proposal.state = "expired";
      throw new Error("PROPOSAL_EXPIRED");
    }
    proposal.state = params.decision;
    proposal.decisionActor = params.decisionActor;
    proposal.updatedAt = /* @__PURE__ */ new Date();
    return structuredClone(proposal);
  }
  async getProposal(params) {
    const ws = this.workspaces.get(params.workspaceId);
    if (!ws || ws.ownerId !== params.ownerId) throw new Error("WORKSPACE_NOT_FOUND");
    const p = this.proposals.get(params.proposalId);
    return p && p.workspaceId === params.workspaceId ? structuredClone(p) : null;
  }
  async listProposals(params) {
    const ws = this.workspaces.get(params.workspaceId);
    if (!ws || ws.ownerId !== params.ownerId) throw new Error("WORKSPACE_NOT_FOUND");
    return Array.from(this.proposals.values()).filter((p) => p.workspaceId === params.workspaceId && (!params.state || p.state === params.state)).map((p) => structuredClone(p));
  }
};
function createMemoryInteractionRepository() {
  return new MemoryInteractionRepository();
}

// src/runtime/sse.ts
var SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store, no-transform",
  "x-accel-buffering": "no",
  connection: "keep-alive"
};
var frame = (e) => `id: ${e.sequence}
event: ${e.type}
data: ${JSON.stringify(e)}

`;
async function streamEvents(h, ownerId, workspaceId, after, opts = {}) {
  const first = await h.getEvents(ownerId, workspaceId, after);
  if (first.status !== 200) return new Response(JSON.stringify(first.body), { status: first.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const { pollMs = 150, maxPollMs = 2e3, maxMs = 25e3, heartbeatMs = 1e4, signal } = opts;
  let delay = pollMs;
  const enc = new TextEncoder();
  let cursor = after;
  let closed = false;
  let onAbort;
  const stream = new ReadableStream({
    async start(controller) {
      const started = Date.now();
      let lastBeat = started;
      let streamError = null;
      const send = (s) => {
        if (!closed) controller.enqueue(enc.encode(s));
      };
      const close = () => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
          }
        }
      };
      onAbort = close;
      if (signal) {
        if (signal.aborted) {
          close();
          return;
        }
        signal.addEventListener("abort", close);
      }
      send("retry: 1000\n\n");
      let batch = first.body.events;
      try {
        while (!closed) {
          for (const e of batch) {
            send(frame(e));
            cursor = e.sequence;
          }
          delay = batch.length > 0 ? pollMs : Math.min(Math.max(maxPollMs, pollMs), Math.round(delay * 1.5));
          if (Date.now() - lastBeat >= heartbeatMs) {
            send(": hb\n\n");
            lastBeat = Date.now();
          }
          if (Date.now() - started >= maxMs) break;
          await new Promise((r) => setTimeout(r, Math.min(delay, Math.max(0, maxMs - (Date.now() - started)))));
          if (closed) break;
          const next = await h.getEvents(ownerId, workspaceId, cursor);
          if (next.status !== 200) {
            if (!closed && !signal?.aborted) {
              streamError = new Error(`SSE_UPSTREAM_${next.status}`);
            }
            break;
          }
          batch = next.body.events;
        }
      } catch (err) {
        if (!closed && !signal?.aborted) {
          streamError = err;
        }
      } finally {
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        if (streamError && !closed && !signal?.aborted) {
          closed = true;
          try {
            controller.error(streamError);
          } catch {
          }
        } else {
          close();
        }
      }
    },
    cancel() {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      closed = true;
    }
  });
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}

// src/runtime/telemetry.ts
function createCompositeTelemetry(ports) {
  return {
    onActionStart(e) {
      for (const p of ports) p.onActionStart?.(e);
    },
    onActionEnd(e) {
      for (const p of ports) p.onActionEnd?.(e);
    },
    onTurnStart(e) {
      for (const p of ports) p.onTurnStart?.(e);
    },
    onTurnEnd(e) {
      for (const p of ports) p.onTurnEnd?.(e);
    }
  };
}

// src/client/broadcast.ts
function createCrossTabCoordinator(opts) {
  const { workspaceId } = opts;
  const tabId = opts.tabId ?? (typeof crypto !== "undefined" ? crypto.randomUUID() : Math.random().toString(36).slice(2));
  const heartbeatInterval = opts.heartbeatIntervalMs ?? 1e3;
  const leaderTimeout = opts.leaderTimeoutMs ?? 2500;
  if (typeof BroadcastChannel === "undefined") {
    return {
      isLeader: () => true,
      broadcastEvent: () => {
      },
      onEvent: () => () => {
      },
      onLeadershipChange: () => () => {
      },
      destroy: () => {
      }
    };
  }
  const channel = new BroadcastChannel(`ib:crosstab:${workspaceId}`);
  let leader = false;
  let leaderId = null;
  let lastHeartbeat = Date.now();
  let destroyed = false;
  let heartbeatTimer = null;
  let checkTimer = null;
  const eventListeners = /* @__PURE__ */ new Set();
  const leadershipListeners = /* @__PURE__ */ new Set();
  function notifyLeadership(next) {
    if (leader !== next) {
      leader = next;
      leadershipListeners.forEach((fn) => fn(leader));
    }
  }
  function assumeLeadership() {
    if (destroyed || leader) return;
    leaderId = tabId;
    notifyLeadership(true);
    startHeartbeat();
  }
  function startHeartbeat() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (destroyed || !leader) return;
      channel.postMessage({
        type: "heartbeat",
        workspaceId,
        leaderId: tabId,
        timestamp: Date.now()
      });
    }, heartbeatInterval);
  }
  const initialDelay = 100 + Math.floor(Math.random() * 200);
  setTimeout(() => {
    if (destroyed) return;
    if (!leaderId) {
      assumeLeadership();
    }
  }, initialDelay);
  checkTimer = setInterval(() => {
    if (destroyed || leader) return;
    if (Date.now() - lastHeartbeat > leaderTimeout) {
      assumeLeadership();
    }
  }, leaderTimeout / 2);
  channel.onmessage = (ev) => {
    if (destroyed) return;
    const msg = ev.data;
    if (!msg || msg.workspaceId !== workspaceId) return;
    if (msg.type === "heartbeat") {
      lastHeartbeat = Date.now();
      if (msg.leaderId !== tabId) {
        leaderId = msg.leaderId;
        if (leader) {
          if (tabId > msg.leaderId) {
            clearInterval(heartbeatTimer);
            notifyLeadership(false);
          }
        }
      }
    } else if (msg.type === "yield") {
      if (leaderId === msg.leaderId) {
        leaderId = null;
        assumeLeadership();
      }
    } else if (msg.type === "event") {
      if (msg.tabId !== tabId) {
        eventListeners.forEach((fn) => fn(msg.event));
      }
    }
  };
  const handleUnload = () => {
    if (leader) {
      try {
        channel.postMessage({
          type: "yield",
          workspaceId,
          leaderId: tabId
        });
      } catch {
      }
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", handleUnload);
  }
  return {
    isLeader: () => leader,
    broadcastEvent(event) {
      if (destroyed) return;
      channel.postMessage({
        type: "event",
        workspaceId,
        tabId,
        event
      });
    },
    onEvent(handler) {
      eventListeners.add(handler);
      return () => eventListeners.delete(handler);
    },
    onLeadershipChange(handler) {
      leadershipListeners.add(handler);
      return () => leadershipListeners.delete(handler);
    },
    destroy() {
      destroyed = true;
      clearInterval(heartbeatTimer);
      clearInterval(checkTimer);
      handleUnload();
      if (typeof window !== "undefined") {
        window.removeEventListener("beforeunload", handleUnload);
      }
      channel.close();
    }
  };
}

// src/client/store.ts
var TransportError = class extends Error {
  constructor(status, code, message) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
  status;
  code;
};
function createInteractionStore(opts) {
  const { workspaceId, transport } = opts;
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const reconnectDelay = opts.reconnectDelayMs ?? 500;
  const maxReconnectDelay = opts.maxReconnectDelayMs ?? 1e4;
  const backoffMultiplier = opts.backoffMultiplier ?? 1.5;
  const withJitter = opts.jitter ?? true;
  const enableHistory = opts.enableHistory ?? true;
  const maxHistory = opts.maxHistory ?? 50;
  let state = {
    workspaceId,
    revision: opts.initialRevision ?? 0,
    sequence: 0,
    view: opts.initialView,
    messages: [],
    connection: "connecting",
    pending: {},
    lastReceipt: null,
    lastError: null,
    isTimeTraveling: false
  };
  const subs = /* @__PURE__ */ new Set();
  let closeStream = null;
  let streamGeneration = 0;
  let stopped = false;
  let resnapshotting = null;
  let resnapshotAgain = false;
  let timer = null;
  let reconnectAttempts = 0;
  const past = [];
  const future = [];
  let isTimeTraveling = false;
  let liveView = opts.initialView;
  let liveRevision = opts.initialRevision ?? 0;
  let historySnapshot = {
    past: [],
    future: [],
    canUndo: false,
    canRedo: false,
    isTimeTraveling: false,
    activeRevision: state.revision
  };
  function updateHistorySnapshot() {
    historySnapshot = {
      past: [...past],
      future: [...future],
      canUndo: past.length > 0,
      canRedo: future.length > 0,
      isTimeTraveling,
      activeRevision: state.revision
    };
  }
  function pushHistory(entry) {
    if (!enableHistory) return;
    past.push(entry);
    if (past.length > maxHistory) past.shift();
    future.length = 0;
    updateHistorySnapshot();
  }
  function recordViewAdvance(nextRev, nextView, summary, action) {
    if (nextRev > liveRevision) {
      pushHistory({
        revision: liveRevision,
        view: liveView,
        summary,
        action,
        timestamp: Date.now()
      });
      liveRevision = nextRev;
      liveView = nextView;
    }
  }
  let coordinator = null;
  if (opts.crossTabSync) {
    coordinator = createCrossTabCoordinator({ workspaceId });
    coordinator.onEvent((event) => {
      onServerEvent(event);
    });
    coordinator.onLeadershipChange((isLeader) => {
      if (isLeader) {
        open();
      } else {
        closeStream?.();
        closeStream = null;
      }
    });
  }
  const set = (next) => {
    const revChanged = state.revision !== next.revision || state.isTimeTraveling !== next.isTimeTraveling;
    state = next;
    if (revChanged) {
      updateHistorySnapshot();
    }
    subs.forEach((f) => f());
  };
  const apply = (e) => set({ ...state, ...reduceInteraction(state, e) });
  function resnapshot() {
    if (resnapshotting) {
      resnapshotAgain = true;
      return resnapshotting;
    }
    resnapshotting ??= transport.getWorkspace().then((s) => {
      if (s.revision >= state.revision) {
        viewRevision = s.revision;
        recordViewAdvance(s.revision, s.snapshot);
        if (!isTimeTraveling) {
          apply({
            kind: "snapshot",
            workspaceId,
            revision: s.revision,
            sequence: Math.max(s.cursor, state.sequence),
            view: s.snapshot,
            messages: s.messages ? mergeMessages(state.messages, s.messages) : state.messages
          });
        }
      }
    }).finally(() => {
      resnapshotting = null;
      const again = resnapshotAgain;
      resnapshotAgain = false;
      if (again && !stopped && viewRevision < state.revision) {
        void resnapshot().catch(() => scheduleReopen());
      }
    });
    return resnapshotting;
  }
  function open() {
    if (stopped) return;
    if (coordinator && !coordinator.isLeader()) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const gen = ++streamGeneration;
    closeStream?.();
    closeStream = transport.openEvents(
      state.sequence,
      (event) => {
        if (gen === streamGeneration) onServerEvent(event);
      },
      (info) => {
        if (gen === streamGeneration) onStreamClose(info);
      }
    );
  }
  function onServerEvent(event) {
    reconnectAttempts = 0;
    if (coordinator && coordinator.isLeader()) {
      coordinator.broadcastEvent(event);
    }
    const before = state;
    apply({ kind: "server", event });
    if (state.connection === "reset_required") {
      void resnapshot().then(open).catch(() => scheduleReopen());
      return;
    }
    if (state.revision > before.revision && event.type === "workspace.committed" && !viewCoversRevision(state.revision)) {
      void resnapshot().catch(() => void 0);
    }
  }
  let viewRevision = opts.initialRevision ?? 0;
  const viewCoversRevision = (rev) => rev <= viewRevision;
  function scheduleReopen() {
    if (stopped) return;
    if (coordinator && !coordinator.isLeader()) return;
    apply({ kind: "connection", value: "reconnecting" });
    const base = reconnectDelay * Math.pow(backoffMultiplier, reconnectAttempts);
    const capped = Math.min(maxReconnectDelay, base);
    const jitterFactor = withJitter ? 1 + (Math.random() * 0.3 - 0.15) : 1;
    const finalDelay = Math.max(1, Math.round(capped * jitterFactor));
    reconnectAttempts++;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void resnapshot().catch(() => void 0).finally(open);
    }, finalDelay);
  }
  function onStreamClose(info) {
    if (stopped) return;
    if (coordinator && !coordinator.isLeader()) return;
    if (info?.normal) {
      reconnectAttempts = 0;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        open();
      }, 0);
      return;
    }
    scheduleReopen();
  }
  return {
    getState: () => state,
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    async connect() {
      stopped = false;
      reconnectAttempts = 0;
      if (opts.initialView !== void 0 && opts.initialRevision !== void 0) {
        viewRevision = opts.initialRevision;
        liveRevision = opts.initialRevision;
        liveView = opts.initialView;
        apply({
          kind: "snapshot",
          workspaceId,
          revision: opts.initialRevision,
          sequence: state.sequence,
          view: opts.initialView,
          messages: state.messages
        });
        open();
      } else {
        const s = await transport.getWorkspace();
        viewRevision = s.revision;
        liveRevision = s.revision;
        liveView = s.snapshot;
        apply({
          kind: "snapshot",
          workspaceId,
          revision: s.revision,
          sequence: Math.max(s.cursor, state.sequence),
          view: s.snapshot,
          messages: s.messages ? mergeMessages(state.messages, s.messages) : state.messages
        });
        open();
      }
    },
    disconnect() {
      stopped = true;
      streamGeneration += 1;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      closeStream?.();
      closeStream = null;
      coordinator?.destroy();
      coordinator = null;
    },
    async dispatchAction(action, entityVersions = []) {
      const actionId = newId();
      apply({ kind: "request_pending", actionId });
      let optimisticApplied = false;
      const priorState = state;
      if (opts.plan && !isTimeTraveling) {
        try {
          const planResult = opts.plan(state.view, action, {
            actionId,
            workspaceId,
            expectedRevision: state.revision,
            currentRevision: state.revision,
            entityVersions: new Map(entityVersions.map((v) => [v.id, v.version]))
          });
          if (planResult && planResult.nextState) {
            optimisticApplied = true;
            set({
              ...state,
              view: planResult.nextState,
              pending: { ...state.pending, [actionId]: "pending" }
            });
          }
        } catch {
        }
      }
      try {
        const res = await transport.commit(
          { actionId, workspaceId, expectedRevision: state.revision, entityVersions, action },
          actionId
        );
        if (res.revision > state.revision) {
          viewRevision = res.revision;
          recordViewAdvance(res.revision, res.snapshot, res.receipt.summary, action);
          set({
            ...state,
            revision: res.revision,
            view: res.snapshot,
            sequence: Math.max(state.sequence, res.cursor),
            pending: omit(state.pending, actionId),
            lastReceipt: { actionId, summary: res.receipt.summary },
            lastError: null,
            isTimeTraveling: false
          });
        } else {
          set({
            ...state,
            view: res.snapshot ?? state.view,
            pending: omit(state.pending, actionId)
          });
        }
        return true;
      } catch (e) {
        const code = e instanceof TransportError ? e.code : "NETWORK";
        let snapshottedOnConflict = false;
        if ((code === "CONFLICT" || code === "STALE_WORKSPACE") && opts.conflictResolution === "rebase") {
          try {
            await resnapshot();
            snapshottedOnConflict = true;
            const rebasedAction = action;
            if (opts.plan) {
              opts.plan(liveView, action, {
                actionId,
                workspaceId,
                expectedRevision: liveRevision,
                currentRevision: liveRevision,
                entityVersions: new Map(entityVersions.map((v) => [v.id, v.version]))
              });
            }
            const retryActionId = newId();
            const res = await transport.commit(
              { actionId: retryActionId, workspaceId, expectedRevision: liveRevision, entityVersions, action: rebasedAction },
              retryActionId
            );
            if (res.revision > state.revision) {
              viewRevision = res.revision;
              recordViewAdvance(res.revision, res.snapshot, res.receipt.summary, action);
              set({
                ...state,
                revision: res.revision,
                view: res.snapshot,
                sequence: Math.max(state.sequence, res.cursor),
                pending: omit(state.pending, actionId),
                lastReceipt: { actionId, summary: res.receipt.summary },
                lastError: null,
                isTimeTraveling: false
              });
            } else {
              set({
                ...state,
                view: res.snapshot ?? state.view,
                sequence: Math.max(state.sequence, res.cursor),
                pending: omit(state.pending, actionId),
                lastReceipt: { actionId: retryActionId, summary: res.receipt.summary },
                lastError: null
              });
            }
            return true;
          } catch {
          }
        }
        if (optimisticApplied && !snapshottedOnConflict) {
          set({
            ...priorState,
            pending: { ...priorState.pending, [actionId]: "failed" },
            lastError: { actionId, code }
          });
        } else {
          apply({ kind: "request_failed", actionId });
          set({ ...state, lastError: { actionId, code } });
        }
        if ((code === "CONFLICT" || code === "STALE_WORKSPACE") && !snapshottedOnConflict) {
          void resnapshot().catch(() => void 0);
        }
        return false;
      }
    },
    async sendMessage(parts) {
      const messageId = newId();
      if (!transport.sendMessage) {
        const err = { code: "MESSAGE_TRANSPORT_UNAVAILABLE", message: "MESSAGE_TRANSPORT_UNAVAILABLE" };
        set({ ...state, lastError: { actionId: messageId, ...err } });
        return { ok: false, error: err };
      }
      try {
        const res = await transport.sendMessage({ id: messageId, parts }, messageId);
        const parsed = interactionMessageSchema.safeParse(res?.message);
        const rawMsg = res?.message && typeof res.message === "object" ? res.message : void 0;
        const acceptedMessage = parsed.success ? parsed.data : {
          id: typeof rawMsg?.id === "string" && rawMsg.id ? rawMsg.id : messageId,
          role: rawMsg?.role === "assistant" || rawMsg?.role === "system" ? rawMsg.role : "user",
          parts: Array.isArray(rawMsg?.parts) ? rawMsg.parts : parts,
          sequence: typeof rawMsg?.sequence === "number" && rawMsg.sequence > 0 ? rawMsg.sequence : typeof res?.cursor === "number" && res.cursor > 0 ? res.cursor : state.sequence + 1,
          runId: typeof rawMsg?.runId === "string" ? rawMsg.runId : null
        };
        const nextMessages = state.messages.some((m) => m.id === acceptedMessage.id) ? state.messages.map((m) => m.id === acceptedMessage.id ? acceptedMessage : m) : [...state.messages, acceptedMessage];
        set({
          ...state,
          messages: nextMessages,
          lastError: null
        });
        return { ok: true, message: acceptedMessage };
      } catch (e) {
        const code = e instanceof TransportError ? e.code : "NETWORK";
        const status = e instanceof TransportError ? e.status : void 0;
        let message = code;
        if (e instanceof TransportError) {
          if (e.message && e.message !== "Internal error" && e.message !== "Invalid request") {
            message = e.message;
          }
        } else if (e instanceof Error && e.message && e.message !== "Failed to fetch" && !/^network/i.test(e.message)) {
          message = e.message;
        }
        set({ ...state, lastError: { actionId: messageId, code, message } });
        return { ok: false, error: { code, message, ...status !== void 0 ? { status } : {} } };
      }
    },
    async runAssistant() {
      if (!transport.runAssistant) return false;
      try {
        await transport.runAssistant();
        return true;
      } catch {
        return false;
      }
    },
    getHistory: () => historySnapshot,
    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    undo() {
      if (past.length === 0) return false;
      const prev = past.pop();
      future.unshift({
        revision: state.revision,
        view: state.view,
        timestamp: Date.now()
      });
      isTimeTraveling = true;
      set({ ...state, revision: prev.revision, view: prev.view, isTimeTraveling: true });
      updateHistorySnapshot();
      return true;
    },
    redo() {
      if (future.length === 0) return false;
      const next = future.shift();
      past.push({
        revision: state.revision,
        view: state.view,
        timestamp: Date.now()
      });
      isTimeTraveling = next.revision !== liveRevision;
      set({ ...state, revision: next.revision, view: next.view, isTimeTraveling });
      updateHistorySnapshot();
      return true;
    },
    timeTravel(rev) {
      if (rev === state.revision) return true;
      if (rev === liveRevision) {
        isTimeTraveling = false;
        set({ ...state, revision: liveRevision, view: liveView, isTimeTraveling: false });
        updateHistorySnapshot();
        return true;
      }
      const match = past.find((e) => e.revision === rev) ?? future.find((e) => e.revision === rev);
      if (!match) return false;
      isTimeTraveling = true;
      set({ ...state, revision: match.revision, view: match.view, isTimeTraveling: true });
      updateHistorySnapshot();
      return true;
    },
    resetTimeTravel() {
      if (!isTimeTraveling) return;
      isTimeTraveling = false;
      set({ ...state, revision: liveRevision, view: liveView, isTimeTraveling: false });
      updateHistorySnapshot();
    },
    isCrossTabLeader: () => coordinator ? coordinator.isLeader() : true
  };
}
function omit(o, k) {
  const { [k]: _drop, ...rest } = o;
  return rest;
}

// src/client/transport.ts
function parseSseStream(stream, onEvent, onClose) {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let eventType = "";
  let eventData = "";
  function processBuffer() {
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      let line = buffer.slice(0, newlineIndex);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      buffer = buffer.slice(newlineIndex + 1);
      if (line === "") {
        if (eventData.length > 0) {
          try {
            const parsed = JSON.parse(eventData);
            onEvent(parsed);
          } catch {
          }
          eventData = "";
          eventType = "";
        }
      } else if (line.startsWith(":")) {
      } else if (line.startsWith("event: ")) {
        eventType = line.slice(7).trim();
      } else if (line.startsWith("event:")) {
        eventType = line.slice(6).trim();
      } else if (line.startsWith("data: ")) {
        const chunk = line.slice(6);
        eventData = eventData.length > 0 ? eventData + "\n" + chunk : chunk;
      } else if (line.startsWith("data:")) {
        const chunk = line.slice(5);
        eventData = eventData.length > 0 ? eventData + "\n" + chunk : chunk;
      }
      newlineIndex = buffer.indexOf("\n");
    }
  }
  void (async () => {
    let closeInfo = { normal: false };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          processBuffer();
        }
      }
      buffer += decoder.decode();
      if (buffer.length > 0) {
        buffer += "\n\n";
        processBuffer();
      }
      closeInfo = { normal: true };
    } catch (error) {
      closeInfo = { normal: false, error };
    } finally {
      onClose(closeInfo);
    }
  })();
}
async function readErrorResponse(res, fallbackCode) {
  let code = fallbackCode;
  let message;
  try {
    const body = await res.json();
    if (body?.code) code = body.code;
    if (typeof body?.message === "string" && body.message.trim()) {
      message = body.message;
    }
  } catch {
  }
  return new TransportError(res.status, code, message);
}
function createHttpTransport(opts) {
  const baseUrl = (opts.baseUrl ?? "/api/interaction/v1").replace(/\/+$/, "");
  const workspaceId = opts.workspaceId;
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  return {
    async getWorkspace() {
      const res = await doFetch(`${baseUrl}/workspaces/${workspaceId}`, {
        method: "GET",
        headers: { accept: "application/json" }
      });
      if (!res.ok) {
        throw await readErrorResponse(res, "NETWORK_ERROR");
      }
      const body = await res.json();
      return body;
    },
    async commit(envelope, idempotencyKey) {
      const res = await doFetch(`${baseUrl}/workspaces/${workspaceId}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": idempotencyKey
        },
        body: JSON.stringify(envelope)
      });
      if (!res.ok) {
        throw await readErrorResponse(res, "INVALID_ACTION");
      }
      const body = await res.json();
      return body;
    },
    async sendMessage(message, idempotencyKey) {
      const res = await doFetch(`${baseUrl}/workspaces/${workspaceId}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": idempotencyKey
        },
        body: JSON.stringify(message)
      });
      if (!res.ok) {
        throw await readErrorResponse(res, "INVALID_ACTION");
      }
      const body = await res.json();
      return body;
    },
    async runAssistant() {
      const res = await doFetch(`${baseUrl}/workspaces/${workspaceId}/run`, {
        method: "POST",
        headers: { "content-type": "application/json" }
      });
      if (!res.ok) {
        throw await readErrorResponse(res, "NETWORK_ERROR");
      }
      const body = await res.json();
      return body;
    },
    openEvents(cursor, onEvent, onClose) {
      const controller = new AbortController();
      let closedByCaller = false;
      void (async () => {
        try {
          const res = await doFetch(`${baseUrl}/workspaces/${workspaceId}/events?after=${cursor}`, {
            method: "GET",
            headers: {
              accept: "text/event-stream",
              "last-event-id": String(cursor)
            },
            signal: controller.signal
          });
          if (!res.ok || !res.body) {
            if (!closedByCaller) onClose({ normal: false, status: res.status });
            return;
          }
          parseSseStream(res.body, onEvent, (info) => {
            if (!closedByCaller) onClose(info);
          });
        } catch (error) {
          if (!closedByCaller) onClose({ normal: false, error });
        }
      })();
      return () => {
        closedByCaller = true;
        controller.abort();
      };
    }
  };
}
export {
  MemoryInteractionRepository,
  PACKAGE_VERSION,
  PROTOCOL_VERSION,
  TransportError,
  actionEnvelopeSchema,
  applyJsonPatch,
  buildVariedSearchSteps,
  buildVariedSearchSummary,
  buildVariedSteps,
  buildVariedTurnSteps,
  changeReceiptSchema,
  computePayloadHash,
  createCompositeTelemetry,
  createCrossTabCoordinator,
  createHttpTransport,
  createImplicitActionDetector,
  createInteractionHandlers,
  createInteractionStore,
  createMemoryInteractionRepository,
  createStageSuggestions,
  defineAction,
  describeToolFailure,
  deterministicUuid,
  entityRefSchema,
  formatShortTopic,
  generateJsonPatch,
  getValueByPointer,
  hasUnansweredInitialUserPrompt,
  hashSeed,
  hostCommandEnvelopeSchema,
  hostCommandReceiptSchema,
  hostResourceBindingSchema,
  interactionEventSchema,
  interactionMessageSchema,
  invertJsonPatch,
  isAnchoredBubbleAtConversationEnd,
  isFatalRunError,
  isJournalInfrastructureError,
  isStructuredToolFailure,
  isSupportedProtocolVersion,
  mergeMessages,
  messagePartSchema,
  parseSseStream,
  pickDeterministic,
  pickStepCount,
  planActionCommit,
  planBatchActionCommit,
  reduceInteraction,
  resolveActivityAnchorMessageId,
  resolveSplitCanvasLayout,
  runAssistantTurn,
  streamEvents,
  toErrorResult,
  toStructuredToolError
};
//# sourceMappingURL=index.js.map
