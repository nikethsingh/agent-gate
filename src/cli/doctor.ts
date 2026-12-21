import {collectSpans, conventionOf, isModelSpan, isToolSpan, mapSpans, toolCallOf} from "../spans/otlp.ts"

export type DoctorRow = {
    detector: string
    status: "full" | "degraded" | "no"
    why: string
}

export type DoctorReport = {
    spans: number
    traces: number
    model_spans: number
    tool_spans: number
    conventions: Record<string, number>
    fields: Record<string, boolean>
    detectors: DoctorRow[]
    notes: string[]
}

export const doctor = (documents: unknown[]): DoctorReport=>{
    const spans = collectSpans(documents)
    const mapped = mapSpans(spans)
    const models = spans.filter(isModelSpan)
    const tools = spans.filter(isToolSpan).map(toolCallOf)
    const has = (pick: (attrs: Record<string, unknown>)=>boolean)=>models.some((span)=>pick(span.attrs))
    const fields = {
        model_calls: models.length > 0,
        token_usage: has((attrs)=>typeof (attrs["gen_ai.usage.input_tokens"] ?? attrs["gen_ai.usage.prompt_tokens"] ?? attrs["llm.token_count.prompt"]) === "number"),
        request_model: has((attrs)=>typeof (attrs["gen_ai.request.model"] ?? attrs["gen_ai.response.model"] ?? attrs["llm.model_name"]) === "string"),
        tool_calls: tools.length > 0,
        tool_arguments: tools.some((tool)=>tool.argsHash !== null),
        tool_results: tools.some((tool)=>tool.resultHash !== null),
        tool_errors_marked: spans.filter(isToolSpan).some((span)=>span.statusCode !== 0 || typeof span.attrs["gen_ai.tool.status"] === "string"),
        agent_name: spans.some((span)=>typeof span.attrs["gen_ai.agent.name"] === "string" || span.attrs["openinference.span.kind"] === "AGENT"),
        conversation_id: spans.some((span)=>typeof span.attrs["gen_ai.conversation.id"] === "string")
    }
    const row = (detector: string, full: boolean, degraded: boolean, whyFull: string, whyDegraded: string, whyNo: string): DoctorRow=>full ? {detector, status: "full", why: whyFull} : degraded ? {detector, status: "degraded", why: whyDegraded} : {detector, status: "no", why: whyNo}
    const content = fields.tool_arguments && fields.tool_results
    const detectors: DoctorRow[] = [
        row("budget_overrun (calls, time)", fields.model_calls, false, "model call spans are present", "", "no model call spans: nothing to count"),
        row("budget_overrun (tokens, spend)", fields.token_usage && fields.request_model, fields.model_calls, "token usage and model names are present", "model calls are present but token usage or model names are missing, so token and spend caps cannot count them", "no model call spans"),
        row("exact_loop", fields.tool_calls && content, fields.tool_calls, "tool calls carry arguments and results", "tool calls carry no arguments or results: turn on content capture, otherwise only the tool name repeats and verdicts are capped at warn", "no tool spans: tool loops are invisible"),
        row("cycle_loop", fields.tool_calls && content, fields.tool_calls, "tool names and results are present", "tool names are present but results are not, so progress cannot be checked", "no tool spans"),
        row("stall", fields.tool_calls && fields.tool_results, false, "tool results are present", "", fields.tool_calls ? "tool results are missing: turn on content capture" : "no tool spans"),
        row("error_cascade", fields.tool_calls && (fields.tool_errors_marked || fields.tool_results), fields.model_calls, "tool spans carry a status or results", "only model call failures can be seen", "no spans to judge"),
        row("context_bloat", fields.token_usage, false, "input token counts are present", "", "no input token counts on model spans"),
        row("ping_pong", fields.agent_name, fields.model_calls, "spans name their agent", "agents are told apart only by service name, so two agents in one service look like one", "no model call spans")
    ]
    const traces = new Set(spans.map((span)=>span.traceId)).size
    const conventions: Record<string, number> = {}
    for(const span of spans){
        const name = conventionOf(span)
        conventions[name] = (conventions[name] ?? 0) + 1
    }
    return {spans: spans.length, traces, model_spans: models.length, tool_spans: tools.length, conventions, fields, detectors, notes: mapped.notes}
}

export const formatDoctor = (report: DoctorReport)=>{
    const lines = [
        "Agent Gate doctor: what these spans can feed",
        `  ${report.spans} spans in ${report.traces} trace(s): ${report.model_spans} model calls, ${report.tool_spans} tool calls; conventions ${Object.entries(report.conventions).map(([name, count])=>`${name} ${count}`).join(", ")}`,
        `  fields: ${Object.entries(report.fields).map(([name, present])=>`${name} ${present ? "yes" : "no"}`).join(", ")}`,
        ""
    ]
    for(const item of report.detectors){
        lines.push(`  ${item.status === "full" ? "full    " : item.status === "degraded" ? "degraded" : "no      "}  ${item.detector}: ${item.why}`)
    }
    for(const note of report.notes){
        lines.push(`  note: ${note}`)
    }
    return lines.join("\n")
}
