import {z} from "zod"
import type {Action, DetectorName, Level, Verdict} from "./events.ts"

const action = z.enum(["observe", "warn", "stop"])
const detector = z.enum(["budget_overrun", "exact_loop"])
const positive = z.number().positive()
const count = z.number().int().positive()

const runCaps = z.object({
    model_calls: count.default(200),
    wall_clock_s: positive.default(1800),
    spend_usd: positive.default(50),
    tool_calls: count.default(5000),
    total_tokens: count.default(20000000),
    input_tokens: count.optional(),
    output_tokens: count.optional(),
    idle_timeout_s: positive.optional()
})

const callCaps = z.object({
    max_input_tokens: count.optional(),
    max_output_tokens: count.optional(),
    max_duration_s: positive.optional()
})

const sessionCaps = z.object({
    window_s: positive.default(3600),
    model_calls: count.default(3000),
    spend_usd: positive.default(100),
    total_tokens: count.optional(),
    input_tokens: count.optional(),
    output_tokens: count.optional()
})

const agentCaps = z.object({
    window_s: positive.default(86400),
    model_calls: count.optional(),
    spend_usd: positive.default(500),
    total_tokens: count.optional(),
    input_tokens: count.optional(),
    output_tokens: count.optional()
})

const exactLoop = z.object({
    request_repeats: z.number().int().min(3).default(3),
    tool_consecutive: z.number().int().min(3).default(3),
    tool_window: z.number().int().min(3).default(10),
    tool_window_repeats: z.number().int().min(3).default(5),
    ignore_tools: z.array(z.string()).default([])
})

const levels = (approaching: Action, triggered: Action)=>z.object({
    approaching: action.default(approaching),
    triggered: action.default(triggered)
})

const partialLevels = z.object({approaching: action, triggered: action}).partial()

const agentOverride = z.object({
    name: z.string().optional(),
    caps: z.object({
        run: runCaps.partial().strict().optional(),
        call: callCaps.partial().strict().optional(),
        agent: agentCaps.partial().strict().optional()
    }).strict().optional(),
    exact_loop: exactLoop.partial().strict().optional(),
    actions: z.object({
        budget_overrun: partialLevels.strict().optional(),
        exact_loop: partialLevels.strict().optional()
    }).strict().optional()
}).strict()

const identity = z.object({
    run_header: z.string().default("x-agent-gate-run-id"),
    session_header: z.string().default("x-agent-gate-session-id"),
    agent_header: z.string().default("x-agent-gate-agent"),
    baggage_run: z.string().default("agent_gate.run_id"),
    baggage_session: z.string().default("session.id"),
    baggage_agent: z.string().default("agent_gate.agent")
})

export const profileLabelSchema = z.object({
    gives: z.enum(["run", "session", "agent"]),
    from: z.enum(["header", "value"]),
    name: z.string().regex(/^[A-Za-z0-9-]{1,100}$/).optional(),
    value: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional()
}).strict().refine((label)=>label.from === "header" ? label.name !== undefined : label.value !== undefined, {message: "a header label needs a name, a value label needs a value"})

export const clientSchema = z.object({
    description: z.string().optional(),
    source: z.string().optional(),
    labels: z.array(profileLabelSchema).min(1),
    defaults: agentOverride.optional()
}).strict().refine((client)=>client.labels.some((label)=>label.from === "header"), {message: "a client profile needs at least one header label, so it applies only to that client's calls"})

export const providerSchema = z.object({
    url: z.url(),
    shapes: z.array(z.string()).min(1),
    status: z.enum(["tried", "untried"]).optional(),
    source: z.string().optional()
}).strict()

export const policySchema = z.object({
    caps: z.object({
        approaching_ratio: z.number().gt(0).lt(1).default(0.8),
        run: runCaps.strict().prefault({}),
        call: callCaps.strict().prefault({}),
        session: sessionCaps.strict().prefault({}),
        agent: agentCaps.strict().prefault({})
    }).strict().prefault({}),
    exact_loop: exactLoop.strict().prefault({}),
    actions: z.object({
        budget_overrun: levels("warn", "stop").strict().prefault({}),
        exact_loop: levels("observe", "warn").strict().prefault({})
    }).strict().prefault({}),
    agents: z.record(z.string(), agentOverride).default({}),
    exempt: z.array(z.object({
        agent: z.string().optional(),
        run: z.string().optional(),
        detectors: z.array(detector).optional()
    }).strict().refine((entry)=>entry.agent !== undefined || entry.run !== undefined, {message: "an exemption needs an agent or a run"})).default([]),
    identity: identity.strict().prefault({}),
    clients: z.record(z.string(), clientSchema).default({}),
    providers: z.record(z.string().regex(/^[a-z0-9-]{1,40}$/), providerSchema).default({}),
    shadow: z.boolean().default(false),
    cooldown_s: positive.default(600),
    run_ttl_s: positive.default(1800),
    deny_ttl_s: positive.default(3600),
    limits: z.object({
        max_runs: count.default(100000),
        max_sessions: count.default(100000),
        max_agents: count.default(10000),
        max_fingerprints_per_run: count.default(512)
    }).strict().prefault({})
}).strict()

export type PolicyInput = z.input<typeof policySchema>
export type Policy = z.infer<typeof policySchema>
export type RunCaps = z.infer<typeof runCaps>
export type CallCaps = z.infer<typeof callCaps>
export type SessionCaps = z.infer<typeof sessionCaps>
export type AgentCaps = z.infer<typeof agentCaps>
export type ExactLoopThresholds = z.infer<typeof exactLoop>
export type IdentityConfig = z.infer<typeof identity>
export type ClientEntry = z.infer<typeof clientSchema>
export type ProviderEntry = z.infer<typeof providerSchema>

export const parsePolicy = (input: unknown): Policy=>{
    return policySchema.parse(input ?? {})
}

export const defaultPolicy = ()=>parsePolicy({})

export type AgentPolicy = {
    name: string
    named: boolean
    runCaps: RunCaps
    callCaps: CallCaps
    sessionCaps: SessionCaps
    agentCaps: AgentCaps
    exactLoop: ExactLoopThresholds
}

export const agentPolicy = (policy: Policy, agent: string): AgentPolicy=>{
    const override = policy.agents[agent]
    return {
        name: override?.name ?? agent,
        named: override !== undefined,
        runCaps: {...policy.caps.run, ...override?.caps?.run},
        callCaps: {...policy.caps.call, ...override?.caps?.call},
        sessionCaps: policy.caps.session,
        agentCaps: {...policy.caps.agent, ...override?.caps?.agent},
        exactLoop: {...policy.exact_loop, ...override?.exact_loop, ignore_tools: [...policy.exact_loop.ignore_tools, ...(override?.exact_loop?.ignore_tools ?? [])]}
    }
}

const runMatches = (wanted: string, runKey: string)=>{
    return wanted === runKey || runKey.slice(runKey.indexOf(":") + 1) === wanted
}

export const isExempt = (policy: Policy, call: {agent: string, runKey: string, detector: DetectorName})=>{
    return policy.exempt.some((entry)=>{
        const agentMatches = entry.agent === undefined || entry.agent === call.agent || entry.agent === policy.agents[call.agent]?.name
        const runMatch = entry.run === undefined || runMatches(entry.run, call.runKey)
        const detectorMatches = entry.detectors === undefined || entry.detectors.includes(call.detector)
        return agentMatches && runMatch && detectorMatches
    })
}

export const configuredAction = (policy: Policy, agent: string, detectorName: DetectorName, level: Level): Action=>{
    const override = policy.agents[agent]?.actions?.[detectorName]?.[level]
    return override ?? policy.actions[detectorName][level]
}

export const unshadowedAction = (policy: Policy, verdict: Verdict): Action=>{
    if(isExempt(policy, verdict)){
        return "observe"
    }
    const chosen = configuredAction(policy, verdict.agent, verdict.detector, verdict.level)
    if(verdict.degraded && chosen === "stop"){
        return "warn"
    }
    return chosen
}

export const actionFor = (policy: Policy, verdict: Verdict): Action=>{
    const chosen = unshadowedAction(policy, verdict)
    return policy.shadow && chosen === "stop" ? "warn" : chosen
}

export const strongest = (actions: Action[]): Action | null=>{
    if(actions.includes("stop")){
        return "stop"
    }
    if(actions.includes("warn")){
        return "warn"
    }
    if(actions.includes("observe")){
        return "observe"
    }
    return null
}
