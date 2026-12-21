import {hash} from "./hash.ts"
import type {Identity} from "./events.ts"
import type {IdentityConfig} from "./policy.ts"

export type HeaderBag = Record<string, string | string[] | undefined>

export type IdentityInput = {
    headers: HeaderBag
    user: string | null
    systemPrompt: string | null
    firstUser: string | null
    config: IdentityConfig
    pathAgent?: string | null
}

export type ResolvedIdentity = Identity & {
    spanId: string | null
}

const clip = (value: string)=>value.trim().slice(0, 200)

export const headerValue = (headers: HeaderBag, name: string)=>{
    const value = headers[name.toLowerCase()]
    if(Array.isArray(value)){
        return value.join(",")
    }
    return value
}

export const parseTraceparent = (value: string | undefined)=>{
    if(!value){
        return null
    }
    const text = value.trim().toLowerCase()
    const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/.exec(text)
    if(!match){
        return null
    }
    const [, version, traceId, spanId, , rest] = match as unknown as [string, string, string, string, string, string | undefined]
    if(version === "ff" || (version === "00" && rest !== undefined)){
        return null
    }
    if(/^0+$/.test(traceId) || /^0+$/.test(spanId)){
        return null
    }
    return {traceId, spanId}
}

export const parseBaggage = (value: string | undefined)=>{
    const entries: Record<string, string> = {}
    if(!value){
        return entries
    }
    for(const member of value.split(",")){
        const pair = member.split(";")[0] ?? ""
        const at = pair.indexOf("=")
        if(at <= 0){
            continue
        }
        const key = pair.slice(0, at).trim()
        const raw = pair.slice(at + 1).trim()
        let decoded = raw
        try{
            decoded = decodeURIComponent(raw)
        }catch(error){
            decoded = raw
        }
        if(key && decoded && entries[key] === undefined){
            entries[key] = decoded
        }
    }
    return entries
}

export const firstParagraph = (text: string)=>{
    const head = (text.split(/\n\s*\n/)[0] ?? "").trim()
    return (head || text.trim()).slice(0, 2000)
}

export const prefixHash = (systemPrompt: string | null, firstUser: string | null)=>{
    return hash(`${systemPrompt ?? ""}\u0000${firstUser ?? ""}`)
}

type LabelContext = {
    input: IdentityInput
    trace: {traceId: string, spanId: string} | null
    baggage: Record<string, string>
}

export type RunRule = {
    source: Identity["runKeySource"]
    find: (context: LabelContext)=>string | null
}

export type SessionRule = {
    find: (context: LabelContext)=>string | null
}

export type AgentRule = {
    source: Identity["agentSource"]
    find: (context: LabelContext)=>string | null
}

const fromHeader = (context: LabelContext, name: string)=>{
    const value = headerValue(context.input.headers, name)?.trim()
    return value ? value : null
}

export const runRules: RunRule[] = [
    {source: "header", find: (context)=>{
        const value = fromHeader(context, context.input.config.run_header)
        return value ? `hdr:${clip(value)}` : null
    }},
    {source: "baggage", find: (context)=>{
        const value = clip(context.baggage[context.input.config.baggage_run] ?? "")
        return value ? `bag:${value}` : null
    }},
    {source: "traceparent", find: (context)=>context.trace ? `trace:${context.trace.traceId}` : null},
    {source: "user", find: (context)=>{
        const user = context.input.user
        return user && user.trim() ? `user:${hash(user.trim())}` : null
    }}
]

export const sessionRules: SessionRule[] = [
    {find: (context)=>{
        const value = clip(context.baggage[context.input.config.baggage_session] ?? "")
        return value ? value : null
    }},
    {find: (context)=>{
        const value = fromHeader(context, context.input.config.session_header)
        return value ? clip(value) : null
    }}
]

export const agentRules: AgentRule[] = [
    {source: "path", find: (context)=>context.input.pathAgent ? clip(context.input.pathAgent) || null : null},
    {source: "header", find: (context)=>{
        const value = fromHeader(context, context.input.config.agent_header)
        return value ? clip(value) : null
    }},
    {source: "baggage", find: (context)=>{
        const value = clip(context.baggage[context.input.config.baggage_agent] ?? "")
        return value ? value : null
    }},
    {source: "system_prompt", find: (context)=>{
        const prompt = context.input.systemPrompt
        return prompt && prompt.trim() ? `sp:${hash(firstParagraph(prompt)).slice(0, 12)}` : null
    }}
]

export type LabelRules = {
    run: RunRule[]
    session: SessionRule[]
    agent: AgentRule[]
}

export const defaultLabelRules: LabelRules = {run: runRules, session: sessionRules, agent: agentRules}

export type ProfileLabel = {
    gives: "run" | "session" | "agent"
    from: "header" | "value"
    name?: string | undefined
    value?: string | undefined
}

export type ClientProfile = {
    name: string
    labels: ProfileLabel[]
}

const profileFind = (label: ProfileLabel)=>(context: LabelContext)=>{
    if(label.from === "value"){
        return label.value ? clip(label.value) || null : null
    }
    return label.name ? fromHeader(context, label.name) : null
}

const profileActive = (profile: ClientProfile, context: LabelContext)=>{
    return profile.labels.some((label)=>label.from === "header" && label.name !== undefined && fromHeader(context, label.name) !== null)
}

export const buildLabelRules = (profiles: ClientProfile[]): LabelRules=>{
    const run: RunRule[] = []
    const session: SessionRule[] = []
    const agent: AgentRule[] = []
    for(const profile of profiles){
        for(const label of profile.labels){
            const find = profileFind(label)
            const guarded = (context: LabelContext)=>profileActive(profile, context) ? find(context) : null
            if(label.gives === "run"){
                run.push({source: "profile", find: (context)=>{
                    const value = guarded(context)
                    return value ? `prof:${clip(value)}` : null
                }})
            }
            if(label.gives === "session"){
                session.push({find: (context)=>{
                    const value = guarded(context)
                    return value ? clip(value) : null
                }})
            }
            if(label.gives === "agent"){
                agent.push({source: "profile", find: (context)=>{
                    const value = guarded(context)
                    return value ? clip(value) : null
                }})
            }
        }
    }
    const explicitRun = runRules.filter((rule)=>rule.source === "header" || rule.source === "baggage")
    const incidentalRun = runRules.filter((rule)=>rule.source === "traceparent" || rule.source === "user")
    const promptAgent = agentRules.filter((rule)=>rule.source === "system_prompt")
    const namedAgent = agentRules.filter((rule)=>rule.source !== "system_prompt")
    return {run: [...explicitRun, ...run, ...incidentalRun], session: [...sessionRules, ...session], agent: [...namedAgent, ...agent, ...promptAgent]}
}

export const resolveIdentity = (input: IdentityInput, rules: LabelRules = defaultLabelRules): ResolvedIdentity=>{
    const trace = parseTraceparent(headerValue(input.headers, "traceparent"))
    const context: LabelContext = {input, trace, baggage: parseBaggage(headerValue(input.headers, "baggage"))}
    let runKey = `prefix:${prefixHash(input.systemPrompt, input.firstUser)}`
    let runKeySource: Identity["runKeySource"] = "prefix_hash"
    for(const rule of rules.run){
        const found = rule.find(context)
        if(found){
            runKey = found
            runKeySource = rule.source
            break
        }
    }
    let sessionKey: string | null = null
    for(const rule of rules.session){
        const found = rule.find(context)
        if(found){
            sessionKey = found
            break
        }
    }
    let agent = "unknown"
    let agentSource: Identity["agentSource"] = "unknown"
    for(const rule of rules.agent){
        const found = rule.find(context)
        if(found){
            agent = found
            agentSource = rule.source
            break
        }
    }
    return {runKey, runKeySource, sessionKey, agent, agentSource, spanId: trace?.spanId ?? null}
}
