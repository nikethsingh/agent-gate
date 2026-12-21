import {z} from "zod"

export const runKeySources = ["traceparent", "baggage", "header", "profile", "lineage", "user", "conversation_id", "trace_id", "prefix_hash"] as const
export const agentSources = ["header", "path", "baggage", "profile", "system_prompt", "span", "unknown"] as const

export const toolStepSchema = z.object({
    id: z.string(),
    name: z.string(),
    argsHash: z.string().nullable(),
    resultHash: z.string().nullable(),
    error: z.boolean().optional(),
    empty: z.boolean().optional()
})

export const identitySchema = z.object({
    runKey: z.string(),
    runKeySource: z.enum(runKeySources),
    sessionKey: z.string().nullable(),
    agent: z.string(),
    agentSource: z.enum(agentSources)
})

export const preCallSchema = identitySchema.extend({
    kind: z.literal("pre_call"),
    ts: z.number(),
    stepId: z.string(),
    dialect: z.string(),
    model: z.string().nullable(),
    fingerprint: z.string().nullable(),
    toolSteps: z.array(toolStepSchema).nullable(),
    missing: z.array(z.string()),
    lineage: z.array(z.string()).optional(),
    estimatedInputTokens: z.number().optional(),
    requestedOutputTokens: z.number().nullable().optional()
})

export const usageSchema = z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cachedInputTokens: z.number().optional(),
    cacheWriteInputTokens: z.number().optional()
})

export const postCallSchema = identitySchema.extend({
    kind: z.literal("post_call"),
    ts: z.number(),
    stepId: z.string(),
    model: z.string().nullable(),
    fingerprint: z.string().nullable(),
    status: z.number(),
    ok: z.boolean(),
    usage: usageSchema.nullable(),
    durationMs: z.number(),
    estimatedInputTokens: z.number().optional()
})

export const eventSchema = z.discriminatedUnion("kind", [preCallSchema, postCallSchema])

export type ToolStep = z.infer<typeof toolStepSchema>
export type Identity = z.infer<typeof identitySchema>
export type PreCallEvent = z.infer<typeof preCallSchema>
export type PostCallEvent = z.infer<typeof postCallSchema>
export type Usage = z.infer<typeof usageSchema>
export type GateEvent = z.infer<typeof eventSchema>

export const detectorNames = ["budget_overrun", "exact_loop", "cycle_loop", "stall", "error_cascade", "context_bloat", "cost_velocity", "ping_pong", "semantic_loop", "false_done", "goal_drift"] as const
export const judgeDetectors = new Set<string>(["semantic_loop", "false_done", "goal_drift"])
export type DetectorName = typeof detectorNames[number]
export type Level = "approaching" | "triggered"
export type Scope = "run" | "session" | "agent"
export type Action = "observe" | "warn" | "stop"
export type EvidenceValue = string | number | boolean | null | string[]

export type Verdict = {
    detector: DetectorName
    level: Level
    signal: string
    scope: Scope
    key: string
    runKey: string
    sessionKey: string | null
    agent: string
    stepId: string
    firstBadStep: string | null
    ts: number
    degraded: boolean
    missing: string[]
    summary: string
    evidence: Record<string, EvidenceValue>
}

export type RunSnapshot = {
    modelCalls: number
    inputTokens: number
    outputTokens: number
    spendUsd: number
    unpricedCalls: number
    durationS: number
}

export type PolicyDecision = {
    verdict: Verdict
    action: Action
    shadowed?: boolean
    notify: boolean
    agentName: string
    run: RunSnapshot
}

export type IdentityHint = {
    agent: string
    singleCallRuns: number
    ts: number
}

export type Decision = {
    action: "allow" | Action
    refusal: Verdict | null
    decisions: PolicyDecision[]
    event?: PreCallEvent
    hint?: IdentityHint
}
