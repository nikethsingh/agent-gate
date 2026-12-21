import type {Verdict} from "./events.ts"

export const suggestedFix = (verdict: Verdict)=>{
    if(verdict.detector === "exact_loop" && verdict.signal === "request_fingerprint"){
        return "The model was sent the same request again after it had answered it. Add an iteration cap or a progress check to the step that repeats, and do not retry a step with unchanged input"
    }
    if(verdict.detector === "exact_loop"){
        const tool = String(verdict.evidence.tool ?? "the tool")
        return `${tool} keeps returning the same result for the same arguments. Add a guard for that result (an empty-result guard if it is empty) or cap retries of ${tool}`
    }
    if(verdict.detector === "cycle_loop"){
        return `The agent keeps going round the same sequence of tools (${String((verdict.evidence.pattern as string[] | undefined)?.join(" → ") ?? "")}) without new results. Give the loop an exit condition, or tell the agent to answer with what it has after a few rounds`
    }
    if(verdict.detector === "stall"){
        return "Different tool calls keep returning the same result, often an empty one. Add an empty-result guard that makes the agent stop and report, or fix the tool's data source"
    }
    if(verdict.detector === "error_cascade" && verdict.signal === "upstream_error"){
        return "The model API keeps failing the same way. Back off between retries, check the key, quota and model name, and cap client retries"
    }
    if(verdict.detector === "error_cascade"){
        return `${String(verdict.evidence.tool ?? "A tool")} keeps failing with the same error. Stop retrying it after one or two failures and surface the error, or fix the tool`
    }
    if(verdict.detector === "context_bloat"){
        return "The context keeps growing. Trim or summarise old tool results, or keep large documents out of the conversation and retrieve only the parts needed"
    }
    if(verdict.detector === "cost_velocity"){
        return "Each step now costs far more than this agent's usual steps. Look for a context that is no longer trimmed or a switch to a larger model, and re-run agent-gate baseline if the new cost is expected"
    }
    if(verdict.detector === "ping_pong"){
        return "Two agents keep handing the same work to each other. Give the reviewer a round limit, or let the writer stop after a set number of revisions"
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
