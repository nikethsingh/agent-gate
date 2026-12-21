import {describe, it, expect} from "vitest"
import {fetchTraces, phoenixToOtlp} from "../../src/cli/fetch.ts"
import {importLangfuse, importLangsmith} from "../../src/cli/importers.ts"
import {collectSpans, mapSpans, normaliseId} from "../../src/spans/otlp.ts"
import {analyze} from "../../src/cli/analyze.ts"
import {parsePolicy} from "../../src/core/policy.ts"
import {emptyPrices} from "../../src/core/prices.ts"

const loop = (count: number)=>Array.from({length: count}, (_, index)=>index)

describe("trace readers", ()=>{
    it("reads Tempo's base64 ids, enum kinds and string integers as the live API returns them", async ()=>{
        const traceId = Buffer.from("0149e59c98eebd07ef2ce79c40819fce", "hex").toString("base64")
        const trace = {batches: [{resource: {attributes: [{key: "service.name", value: {stringValue: "agent-gate"}}]}, scopeSpans: [{scope: {name: "agent-gate"}, spans: [{traceId, spanId: Buffer.from("620daf5dc9aa1c7a", "hex").toString("base64"), name: "chat m", kind: "SPAN_KIND_CLIENT", startTimeUnixNano: "1797869164892000000", endTimeUnixNano: "1797869165641000000", attributes: [{key: "gen_ai.operation.name", value: {stringValue: "chat"}}, {key: "gen_ai.usage.input_tokens", value: {intValue: "19"}}, {key: "gen_ai.usage.output_tokens", value: {intValue: "5"}}], status: {code: "STATUS_CODE_ERROR"}}]}]}]}
        const seen: string[] = []
        const documents = await fetchTraces({from: "tempo", url: "http://tempo:3200/", since: 0, until: 1000, limit: 5, service: "agent-gate", get: async (url)=>{
            seen.push(url)
            return url.includes("/api/search") ? {status: 200, body: {traces: [{traceID: "149e59c98eebd07ef2ce79c40819fce"}]}} : {status: 200, body: trace}
        }})
        expect(seen[0]).toContain("tags=service.name%3Dagent-gate")
        const spans = collectSpans(documents)
        expect(spans[0]).toMatchObject({traceId: "0149e59c98eebd07ef2ce79c40819fce", spanId: "620daf5dc9aa1c7a", kind: 3, statusCode: 2})
        const mapped = mapSpans(spans)
        expect(mapped.events[1]).toMatchObject({kind: "post_call", ok: false, usage: {inputTokens: 19, outputTokens: 5}})
    })

    it("pads Tempo's trimmed hex trace ids", ()=>{
        expect(normaliseId("149e59c98eebd07ef2ce79c40819fce", 16)).toBe("0149e59c98eebd07ef2ce79c40819fce")
    })

    it("asks Jaeger's v3 API per service and reads its OTLP result", async ()=>{
        let asked = ""
        const documents = await fetchTraces({from: "jaeger", url: "http://jaeger:16686", since: 0, until: 1000, limit: 5, service: "svc", get: async (url)=>{
            asked = url
            return {status: 200, body: {result: {resourceSpans: [{resource: {attributes: []}, scopeSpans: [{spans: [{traceId: "a".repeat(32), spanId: "b".repeat(16), name: "chat m", startTimeUnixNano: "1", endTimeUnixNano: "2", attributes: [{key: "gen_ai.operation.name", value: {stringValue: "chat"}}]}]}]}]}}}
        }})
        expect(asked).toContain("/api/v3/traces?query.service_name=svc")
        expect(mapSpans(collectSpans(documents)).modelSpans).toBe(1)
        await expect(fetchTraces({from: "jaeger", url: "http://j", since: 0, until: 1, limit: 1, get: async ()=>({status: 200, body: {}})})).rejects.toThrow(/needs --service/)
    })

    it("turns Phoenix's flat spans into OTLP and follows its cursor", async ()=>{
        const span = (index: number)=>({name: "check_order", context: {trace_id: "c".repeat(32), span_id: `${index}`.padStart(16, "0")}, parent_id: null, span_kind: "TOOL", start_time: `2026-12-21T10:00:0${index}Z`, end_time: `2026-12-21T10:00:0${index}.5Z`, status_code: "OK", attributes: {openinference: {span: {kind: "TOOL"}}, tool: {name: "check_order"}, input: {value: "{\"id\":1}"}, output: {value: "pending"}}})
        let pages = 0
        const documents = await fetchTraces({from: "phoenix", url: "http://phoenix:6006", since: 0, until: 1000, limit: 5, project: "agents", get: async (url)=>{
            pages++
            return url.includes("cursor=") ? {status: 200, body: {data: [span(3), span(4)], next_cursor: null}} : {status: 200, body: {data: [span(1), span(2)], next_cursor: "next"}}
        }})
        expect(pages).toBe(2)
        const spans = collectSpans(documents)
        expect(spans.length).toBe(4)
        expect(spans[0]?.attrs["openinference.span.kind"]).toBe("TOOL")
        expect(phoenixToOtlp([]).resourceSpans[0]?.scopeSpans[0]?.spans).toEqual([])
    })
})

describe("importers", ()=>{
    it("rebuilds a Langfuse tool loop well enough for the detectors to stop it", async ()=>{
        const traceId = "11111111-2222-3333-4444-555555555555"
        const observations = loop(4).flatMap((index)=>[
            {id: `gen-${index}`, traceId, type: "GENERATION", name: "chat", startTime: `2026-12-21T10:00:${10 + index * 2}Z`, endTime: `2026-12-21T10:00:${10 + index * 2}.5Z`, model: "gpt-test", input: [{role: "user", content: `status? ${index}`}], usageDetails: {input: 100 + index, output: 10}},
            {id: `tool-${index}`, traceId, type: "TOOL", name: "check_order", startTime: `2026-12-21T10:00:${11 + index * 2}Z`, endTime: `2026-12-21T10:00:${11 + index * 2}.2Z`, input: {order_id: "A1"}, output: "processing"}
        ])
        const auths: string[] = []
        const documents = await importLangfuse({url: "https://cloud.langfuse.com", since: 0, limit: 10, auth: {authorization: "Basic test"}, call: async (method, url, headers)=>{
            auths.push(headers.authorization ?? "")
            return url.includes("/traces?") ? {status: 200, body: {data: [{id: traceId, name: "support-agent"}]}} : {status: 200, body: {data: observations, meta: {totalPages: 1}}}
        }})
        expect(auths.every((value)=>value === "Basic test")).toBe(true)
        const report = analyze([{file: "langfuse.json", text: JSON.stringify(documents[0])}], {policy: parsePolicy({actions: {exact_loop: {triggered: "stop"}}}), prices: emptyPrices})
        expect(report.runs[0]?.agent).toBe("support-agent")
        expect(report.runs[0]?.would_stop_at_call).toBe(4)
    })

    it("rebuilds a LangSmith run tree, finding the project first", async ()=>{
        const trace = "99999999-8888-7777-6666-555555555555"
        const runs = [{id: trace, trace_id: trace, parent_run_id: null, name: "billing-agent", run_type: "chain", start_time: "2026-12-21T10:00:00", end_time: "2026-12-21T10:01:00"}, ...loop(5).flatMap((index)=>[
            {id: `0000000${index}-aaaa-bbbb-cccc-dddddddddddd`, trace_id: trace, parent_run_id: trace, name: "ChatOpenAI", run_type: "llm", start_time: `2026-12-21T10:00:${10 + index * 2}`, end_time: `2026-12-21T10:00:${10 + index * 2}.5`, prompt_tokens: 50, completion_tokens: 5, extra: {invocation_params: {model: "gpt-test"}}, inputs: {messages: [index]}},
            {id: `1000000${index}-aaaa-bbbb-cccc-dddddddddddd`, trace_id: trace, parent_run_id: trace, name: "refund", run_type: "tool", start_time: `2026-12-21T10:00:${11 + index * 2}`, end_time: `2026-12-21T10:00:${11 + index * 2}.2`, inputs: {id: 7}, outputs: null, error: "PaymentGatewayError: declined"}
        ])]
        const calls: string[] = []
        const documents = await importLangsmith({url: "https://api.smith.langchain.com", since: 0, limit: 5, project: "billing", auth: {"x-api-key": "test"}, call: async (method, url)=>{
            calls.push(`${method} ${url.split("?")[0]}`)
            return url.includes("/sessions") ? {status: 200, body: [{id: "sess-1"}]} : {status: 200, body: {runs, cursors: {next: null}}}
        }})
        expect(calls).toEqual(["GET https://api.smith.langchain.com/api/v1/sessions", "POST https://api.smith.langchain.com/api/v1/runs/query"])
        const report = analyze([{file: "langsmith.json", text: JSON.stringify(documents[0])}], {policy: parsePolicy({}), prices: emptyPrices})
        expect(report.runs[0]?.agent).toBe("billing-agent")
        expect(report.runs[0]?.findings.some((finding)=>finding.detector === "error_cascade" && finding.level === "triggered")).toBe(true)
    })
})
