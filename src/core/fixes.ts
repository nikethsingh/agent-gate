import type {Verdict} from "./events.ts"

export const suggestedFix = (verdict: Verdict)=>{
    if(verdict.detector === "exact_loop" && verdict.signal === "request_fingerprint"){
        return "The model was sent the same request again after it had answered it. Add an iteration cap or a progress check to the step that repeats, and do not retry a step with unchanged input"
    }
    if(verdict.detector === "exact_loop"){
        const tool = String(verdict.evidence.tool ?? "the tool")
        return `${tool} keeps returning the same result for the same arguments. Add a guard for that result (an empty-result guard if it is empty) or cap retries of ${tool}`
    }
    if(verdict.scope === "session"){
        return "One session kept making calls across many runs. Check the client for automatic retries of a failing turn"
    }
    if(verdict.signal.endsWith("spend_usd")){
        return "Spend passed its cap. Find the step whose input tokens grow and trim its context, or lower the cap for this agent in policy"
    }
    if(verdict.signal.endsWith("wall_clock_s")){
        return "The run went on longer than its cap. Add a turn limit such as max_turns or recursion_limit, or exempt the agent in policy if long runs are expected"
    }
    if(verdict.signal.endsWith("tool_calls")){
        return "The run made more tool calls than its cap. Add a turn limit, or check for a tool the agent keeps calling"
    }
    return "The run made more model calls than its cap. Add a turn limit such as max_turns or recursion_limit, or set a tighter cap for this agent in policy"
}

export const shellQuote = (value: string)=>{
    if(/^[A-Za-z0-9._:@\/+=-]+$/.test(value)){
        return value
    }
    return `'${value.replace(/'/g, "'\\''")}'`
}

export const clearCommand = (scope: string, key: string)=>`agent-gate clear ${shellQuote(`${scope}:${key}`)}`
