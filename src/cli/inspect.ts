import type {InspectEntry} from "../proxy/server.ts"

const standard = new Set(["accept", "accept-encoding", "accept-language", "connection", "content-length", "content-type", "host", "user-agent", "traceparent", "tracestate", "baggage", "anthropic-version", "anthropic-beta", "openai-organization", "openai-project", "x-agent-gate-run-id", "x-agent-gate-session-id", "x-agent-gate-agent", "x-agent-gate-token", "sec-fetch-mode", "x-stainless-retry-count", "x-stainless-timeout"])
const secret = /(authorization|api-key|apikey|token|cookie|secret|password)/i
const labelLike = /(session|run|conversation|thread|trace|request|agent|client|workflow|execution|user)/i

export type HeaderSeen = {
    calls: number
    values: Set<string>
}

export const createInspector = ()=>{
    const headers = new Map<string, HeaderSeen>()
    const shapes = new Map<string, number>()
    const sources = {run: new Map<string, number>(), agent: new Map<string, number>()}
    let calls = 0
    let withUsage = 0
    let judged = 0

    const bump = (map: Map<string, number>, key: string)=>map.set(key, (map.get(key) ?? 0) + 1)

    const add = (entry: InspectEntry)=>{
        calls++
        bump(shapes, entry.dialect ?? "none")
        for(const name of entry.headerNames){
            const seen = headers.get(name) ?? {calls: 0, values: new Set<string>()}
            seen.calls++
            const digest = entry.headerHashes[name]
            if(digest !== undefined && seen.values.size < 50){
                seen.values.add(digest)
            }
            headers.set(name, seen)
        }
        if(entry.pre){
            judged++
            bump(sources.run, entry.pre.runKeySource)
            bump(sources.agent, entry.pre.agentSource)
        }
        if(entry.post?.usage){
            withUsage++
        }
    }

    const line = (entry: InspectEntry)=>{
        const label = entry.pre ? `run from ${entry.pre.runKeySource}, agent from ${entry.pre.agentSource}${entry.pre.sessionKey ? ", session set" : ""}` : "not read (no adapter for this path)"
        const usage = entry.post ? (entry.post.usage ? "usage read" : "no usage") : ""
        return `${entry.method} ${entry.path}  shape ${entry.dialect ?? "none"}  ${label}${usage ? `  ${usage}` : ""}`
    }

    const candidates = ()=>{
        return [...headers.entries()].filter(([name])=>!standard.has(name) && !secret.test(name) && !name.startsWith("x-stainless") && labelLike.test(name)).map(([name, seen])=>({name, calls: seen.calls, distinct: seen.values.size}))
    }

    const summary = (clientName: string)=>{
        const lines: string[] = []
        lines.push(`Inspected ${calls} call(s); ${judged} read by an adapter`)
        lines.push(`  shapes: ${[...shapes.entries()].map(([name, count])=>`${name} ${count}`).join(", ") || "none"}`)
        lines.push(`  run label from: ${[...sources.run.entries()].map(([name, count])=>`${name} ${count}`).join(", ") || "-"}`)
        lines.push(`  agent label from: ${[...sources.agent.entries()].map(([name, count])=>`${name} ${count}`).join(", ") || "-"}`)
        lines.push(`  token usage read on ${withUsage} of ${judged} call(s) read`)
        lines.push(`  header names seen (values are never shown): ${[...headers.keys()].sort().join(", ")}`)
        const found = candidates()
        if(shapes.has("none") && judged === 0){
            lines.push("No call matched a known API shape. Follow the add-dialect skill before writing a profile.")
            return lines.join("\n")
        }
        if(found.length === 0){
            const labelled = [...sources.run.keys()].some((source)=>source !== "prefix_hash" && source !== "user")
            lines.push(labelled ? "The tool already sends a standard run label, so it needs no client profile." : "The tool sends no header of its own that looks like a run or session label, so no profile is drafted. Send x-agent-gate-run-id per run, or name the client with x-agent-gate-agent or /k/<name> in its base URL.")
            return lines.join("\n")
        }
        lines.push("Draft client profile (check it against a recording before you ship it):")
        lines.push("clients:")
        lines.push(`  ${clientName}:`)
        lines.push("    labels:")
        for(const item of found){
            const gives = item.distinct > 1 || /session|run|conversation|thread|execution/i.test(item.name) ? "run" : "agent"
            lines.push(`      - {gives: ${gives}, from: header, name: ${item.name}}`)
            lines.push(`        # seen on ${item.calls} call(s) with ${item.distinct} distinct value(s)`)
        }
        return lines.join("\n")
    }

    return {add, line, summary, candidates}
}
