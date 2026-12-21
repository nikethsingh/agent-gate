import {ZodError} from "zod"
import {parsePolicy, type Policy} from "../core/policy.ts"
import type {Core} from "../core/core.ts"
import type {LimitsControl} from "../proxy/server.ts"

export type LimitsPatch = {
    agent?: string
    caps?: Record<string, Record<string, unknown>>
    actions?: Record<string, Record<string, unknown>>
    shadow?: boolean
}

const plain = (value: unknown): value is Record<string, unknown>=>value !== null && typeof value === "object" && !Array.isArray(value)

const merge = (base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown>=>{
    const out: Record<string, unknown> = {...base}
    for(const [key, value] of Object.entries(patch)){
        if(key === "__proto__" || key === "constructor" || key === "prototype"){
            continue
        }
        const current = out[key]
        if(value === null){
            delete out[key]
        }else if(plain(value) && plain(current)){
            out[key] = merge(current, value)
        }else{
            out[key] = value
        }
    }
    return out
}

const allowedKeys = new Set(["agent", "caps", "actions", "shadow"])

export const readPatch = (input: unknown): LimitsPatch=>{
    if(!plain(input)){
        throw new Error("send a JSON object such as {\"caps\": {\"run\": {\"total_tokens\": 2000000}}}")
    }
    for(const key of Object.keys(input)){
        if(!allowedKeys.has(key)){
            throw new Error(`${key} cannot be changed while the proxy runs. Only caps, actions and shadow can, optionally for one agent`)
        }
    }
    if(input.agent !== undefined && (typeof input.agent !== "string" || input.agent.trim() === "")){
        throw new Error("agent must be an agent name")
    }
    if(input.caps !== undefined && !plain(input.caps)){
        throw new Error("caps must be an object")
    }
    if(input.actions !== undefined && !plain(input.actions)){
        throw new Error("actions must be an object")
    }
    if(input.shadow !== undefined && typeof input.shadow !== "boolean"){
        throw new Error("shadow must be true or false")
    }
    if(input.agent !== undefined && input.shadow !== undefined){
        throw new Error("shadow applies to the whole proxy, not to one agent")
    }
    return input as LimitsPatch
}

export const applyPatch = (policy: Policy, patch: LimitsPatch): Policy=>{
    const raw = policy as unknown as Record<string, unknown>
    const fragment: Record<string, unknown> = {}
    if(patch.agent !== undefined){
        const entry: Record<string, unknown> = {}
        if(patch.caps){
            entry.caps = patch.caps
        }
        if(patch.actions){
            entry.actions = patch.actions
        }
        fragment.agents = {[patch.agent]: entry}
    }else{
        if(patch.caps){
            fragment.caps = patch.caps
        }
        if(patch.actions){
            fragment.actions = patch.actions
        }
        if(patch.shadow !== undefined){
            fragment.shadow = patch.shadow
        }
    }
    return parsePolicy(merge(raw, fragment))
}

const problems = (error: unknown)=>{
    if(error instanceof ZodError){
        return error.issues.map((issue)=>`${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")
    }
    return error instanceof Error ? error.message : String(error)
}

export const describeLimits = (policy: Policy)=>{
    const agents: Record<string, unknown> = {}
    for(const [name, entry] of Object.entries(policy.agents)){
        agents[name] = {name: entry.name ?? name, caps: entry.caps ?? {}, actions: entry.actions ?? {}}
    }
    return {caps: policy.caps, actions: policy.actions, shadow: policy.shadow, agents}
}

export const createLimits = (core: Core, base: Policy)=>{
    let file = base
    const patches: LimitsPatch[] = []

    const build = (from: Policy)=>patches.reduce((policy, patch)=>applyPatch(policy, patch), from)

    const control: LimitsControl = {
        show: ()=>({...describeLimits(core.currentPolicy()), changes: patches}),
        set: (input)=>{
            try{
                const patch = readPatch(input)
                const next = applyPatch(core.currentPolicy(), patch)
                patches.push(patch)
                if(patches.length > 200){
                    patches.splice(0, patches.length - 200)
                }
                core.setPolicy(next)
                return {ok: true, limits: {...describeLimits(next), changes: patches}}
            }catch(error){
                return {ok: false, error: problems(error)}
            }
        }
    }

    const reload = (fresh: Policy)=>{
        try{
            const next = build(fresh)
            file = fresh
            core.setPolicy(next)
            return {ok: true as const, changes: patches.length}
        }catch(error){
            return {ok: false as const, error: problems(error)}
        }
    }

    return {control, reload, base: ()=>file}
}

export const parseDuration = (text: string)=>{
    const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(text.trim())
    if(!match){
        throw new Error(`${text} is not a duration. Use a number of seconds or a value such as 90s, 30m, 2h or 1d`)
    }
    const value = Number(match[1])
    const unit = match[2] ?? "s"
    const factor: Record<string, number> = {ms: 0.001, s: 1, m: 60, h: 3600, d: 86400}
    return value * (factor[unit] as number)
}

const limitFlags: {flag: string, field: string, scopes: string[], kind: "count" | "number" | "duration"}[] = [
    {flag: "modelCalls", field: "model_calls", scopes: ["run", "session", "agent"], kind: "count"},
    {flag: "toolCalls", field: "tool_calls", scopes: ["run"], kind: "count"},
    {flag: "wallClock", field: "wall_clock_s", scopes: ["run"], kind: "duration"},
    {flag: "idleTimeout", field: "idle_timeout_s", scopes: ["run"], kind: "duration"},
    {flag: "spendUsd", field: "spend_usd", scopes: ["run", "session", "agent"], kind: "number"},
    {flag: "totalTokens", field: "total_tokens", scopes: ["run", "session", "agent"], kind: "count"},
    {flag: "inputTokens", field: "input_tokens", scopes: ["run", "session", "agent"], kind: "count"},
    {flag: "outputTokens", field: "output_tokens", scopes: ["run", "session", "agent"], kind: "count"},
    {flag: "maxInputTokens", field: "max_input_tokens", scopes: ["call"], kind: "count"},
    {flag: "maxOutputTokens", field: "max_output_tokens", scopes: ["call"], kind: "count"},
    {flag: "maxDuration", field: "max_duration_s", scopes: ["call"], kind: "duration"},
    {flag: "window", field: "window_s", scopes: ["session", "agent"], kind: "duration"}
]

export const limitsPatch = (options: Record<string, unknown>)=>{
    const scope = String(options.scope ?? "run")
    if(!["run", "call", "session", "agent"].includes(scope)){
        throw new Error("--scope must be run, call, session or agent")
    }
    if(options.agent !== undefined && scope === "session"){
        throw new Error("session caps apply to every agent; drop --agent or pick another --scope")
    }
    const caps: Record<string, number | null> = {}
    for(const item of limitFlags){
        const given = options[item.flag]
        if(given === undefined){
            continue
        }
        if(!item.scopes.includes(scope)){
            throw new Error(`--${item.flag.replace(/[A-Z]/g, (letter)=>`-${letter.toLowerCase()}`)} does not apply to --scope ${scope} (it applies to ${item.scopes.join(", ")})`)
        }
        const text = String(given)
        if(text === "off"){
            caps[item.field] = null
            continue
        }
        const value = item.kind === "duration" ? parseDuration(text) : Number(text.replace(/[_,]/g, ""))
        if(!Number.isFinite(value) || value <= 0){
            throw new Error(`${text} is not a positive number`)
        }
        caps[item.field] = item.kind === "count" ? Math.round(value) : value
    }
    const patch: Record<string, unknown> = {}
    if(options.agent !== undefined){
        patch.agent = String(options.agent)
    }
    if(Object.keys(caps).length > 0){
        patch.caps = {[scope]: caps}
    }
    if(options.shadow !== undefined){
        if(options.shadow !== "on" && options.shadow !== "off"){
            throw new Error("--shadow must be on or off")
        }
        patch.shadow = options.shadow === "on"
    }
    if(options.loops !== undefined){
        if(!["observe", "warn", "stop"].includes(String(options.loops))){
            throw new Error("--loops must be observe, warn or stop")
        }
        patch.actions = {exact_loop: {triggered: String(options.loops)}}
    }
    if(Object.keys(patch).filter((key)=>key !== "agent").length === 0){
        throw new Error("nothing to change: pass a limit such as --total-tokens 2000000 or --wall-clock 30m")
    }
    return patch
}
