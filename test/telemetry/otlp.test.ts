import {describe, it, expect, afterEach} from "vitest"
import {request} from "undici"
import type {AddressInfo} from "node:net"
import {createOtlpExporter, metricsPayload, nanos, parseHeaders, attributes} from "../../src/telemetry/otlp.ts"
import {createRegistry} from "../../src/proxy/metrics.ts"
import {buildProxy} from "../../src/proxy/server.ts"
import {createCore} from "../../src/core/core.ts"
import {parsePolicy} from "../../src/core/policy.ts"
import {startUpstream} from "../helpers/upstream.ts"

const fakeKey = "sk-" + "Qq7".repeat(8)
const closers: (()=>Promise<void>)[] = []

afterEach(async ()=>{
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

type Sent = {url: string, body: Record<string, unknown>}

const capture = (status = 200)=>{
    const sent: Sent[] = []
    return {sent, send: async (url: string, body: string)=>{
        sent.push({url, body: JSON.parse(body) as Record<string, unknown>})
        return status
    }}
}

describe("OTLP exporter", ()=>{
    it("writes nanosecond times as strings and attribute values in OTLP JSON types", ()=>{
        expect(nanos(1797871337441)).toBe("1797871337441000000")
        expect(attributes({a: "x", b: 3, c: 1.5, d: true, e: ["p", "q"], f: null})).toEqual([
            {key: "a", value: {stringValue: "x"}},
            {key: "b", value: {intValue: 3}},
            {key: "c", value: {doubleValue: 1.5}},
            {key: "d", value: {boolValue: true}},
            {key: "e", value: {arrayValue: {values: [{stringValue: "p"}, {stringValue: "q"}]}}}
        ])
        expect(parseHeaders("authorization=Bearer%20abc, x-team = ops")).toEqual({"authorization": "Bearer abc", "x-team": "ops"})
    })

    it("turns cumulative buckets into per-bucket counts and uses OpenTelemetry names", ()=>{
        const registry = createRegistry(()=>1000)
        const observe = registry.histogram("gen_ai_client_token_usage", "tokens", [10, 100])
        observe({gen_ai_token_type: "input"}, 5)
        observe({gen_ai_token_type: "input"}, 50)
        observe({gen_ai_token_type: "input"}, 500)
        registry.counter("agent_gate_calls_total", "calls")({decision: "allowed"}, 2)
        const payload = metricsPayload(registry, [], 2000, 1000)
        const metrics = (payload.resourceMetrics[0] as {scopeMetrics: {metrics: Record<string, unknown>[]}[]}).scopeMetrics[0]?.metrics ?? []
        const tokens = metrics.find((item)=>item.name === "gen_ai.client.token.usage") as {unit: string, histogram: {dataPoints: {bucketCounts: string[], count: string, sum: number, explicitBounds: number[], attributes: unknown[]}[]}}
        expect(tokens.unit).toBe("{token}")
        expect(tokens.histogram.dataPoints[0]?.bucketCounts).toEqual(["1", "1", "1"])
        expect(tokens.histogram.dataPoints[0]?.count).toBe("3")
        expect(tokens.histogram.dataPoints[0]?.attributes).toEqual([{key: "gen_ai.token.type", value: {stringValue: "input"}}])
        const calls = metrics.find((item)=>item.name === "agent_gate.calls") as {sum: {isMonotonic: boolean, aggregationTemporality: number, dataPoints: {asDouble: number, startTimeUnixNano: string}[]}}
        expect(calls.sum.isMonotonic).toBe(true)
        expect(calls.sum.aggregationTemporality).toBe(2)
        expect(calls.sum.dataPoints[0]?.asDouble).toBe(2)
        expect(calls.sum.dataPoints[0]?.startTimeUnixNano).toBe("1000000000")
    })

    it("drops the oldest records past the queue limit and never throws when the collector is down", async ()=>{
        const exporter = createOtlpExporter({endpoint: "http://127.0.0.1:1", maxQueue: 2, flushMs: 60000, send: async ()=>{
            throw new Error("down")
        }, log: ()=>{}})
        closers.push(async ()=>{
            await exporter.close()
        })
        for(let index = 0; index < 5; index++){
            exporter.event({timeUnixNano: "1", observedTimeUnixNano: "1", severityNumber: 9, severityText: "INFO", eventName: "x", body: {stringValue: `${index}`}, attributes: []})
        }
        expect(exporter.stats.dropped).toBe(3)
        await exporter.flush()
        expect(exporter.stats.failures).toBe(1)
        expect(exporter.stats.dropped).toBe(5)
    })

    it("sends a client span under the caller's trace and loop events through the proxy", async ()=>{
        const upstream = await startUpstream(()=>({status: 200, headers: {"content-type": "application/json"}, chunks: [Buffer.from(JSON.stringify({choices: [{message: {role: "assistant", content: "OK"}}], usage: {prompt_tokens: 12, completion_tokens: 3}}))]}))
        closers.push(upstream.close)
        const out = capture()
        const exporter = createOtlpExporter({endpoint: "http://collector:4318", flushMs: 60000, send: out.send, log: ()=>{}})
        const policy = parsePolicy({actions: {exact_loop: {triggered: "stop"}}})
        const {app} = buildProxy({upstream: upstream.url, core: createCore({policy}), identity: policy.identity, log: ()=>{}, provider: "openai", otlp: exporter})
        await app.listen({port: 0, host: "127.0.0.1"})
        closers.push(()=>app.close())
        const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/v1/chat/completions`
        const headers = {"content-type": "application/json", authorization: `Bearer ${fakeKey}`, "x-agent-gate-run-id": "otlp-1", traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}
        for(let index = 0; index < 3; index++){
            const res = await request(url, {method: "POST", headers, body: JSON.stringify({model: "gpt-test", messages: [{role: "user", content: "purple-elephant-prompt"}]})})
            await res.body.dump()
        }
        await exporter.flush()
        const traces = out.sent.find((item)=>item.url === "http://collector:4318/v1/traces")
        const span = (traces?.body as {resourceSpans: {scopeSpans: {spans: Record<string, unknown>[]}[]}[]}).resourceSpans[0]?.scopeSpans[0]?.spans[0] as {traceId: string, parentSpanId: string, kind: number, name: string, attributes: {key: string}[]}
        expect(span.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736")
        expect(span.parentSpanId).toBe("00f067aa0ba902b7")
        expect(span.kind).toBe(3)
        expect(span.name).toBe("chat gpt-test")
        expect(span.attributes.map((item)=>item.key)).toContain("gen_ai.usage.input_tokens")
        const logs = out.sent.find((item)=>item.url === "http://collector:4318/v1/logs")
        const records = (logs?.body as {resourceLogs: {scopeLogs: {logRecords: {eventName: string, severityText: string, traceId: string}[]}[]}[]}).resourceLogs[0]?.scopeLogs[0]?.logRecords ?? []
        expect(records.map((item)=>item.eventName)).toEqual(["agent_gate.run.stopped"])
        expect(records[0]?.severityText).toBe("ERROR")
        expect(records[0]?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736")
        expect((records[0] as {spanId?: string}).spanId).toBeUndefined()
        expect(JSON.stringify(out.sent)).not.toContain(fakeKey)
        expect(JSON.stringify(out.sent)).not.toContain("purple-elephant-prompt")
    })

    it("lets calls through when the exporter itself throws", async ()=>{
        const upstream = await startUpstream(()=>({status: 200, headers: {"content-type": "application/json"}, chunks: [Buffer.from(JSON.stringify({choices: [{message: {role: "assistant", content: "OK"}}], usage: {prompt_tokens: 1, completion_tokens: 1}}))]}))
        closers.push(upstream.close)
        const broken = {span: ()=>{
            throw new Error("exporter broke")
        }, event: ()=>{
            throw new Error("exporter broke")
        }, flush: async ()=>{}, pushMetrics: async ()=>{}, stats: {spansSent: 0, logsSent: 0, metricsSent: 0, dropped: 0, failures: 0}, close: async ()=>{}}
        const policy = parsePolicy({actions: {exact_loop: {triggered: "stop"}}})
        const {app, stats} = buildProxy({upstream: upstream.url, core: createCore({policy}), identity: policy.identity, log: ()=>{}, otlp: broken})
        await app.listen({port: 0, host: "127.0.0.1"})
        closers.push(()=>app.close())
        const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/v1/chat/completions`
        const statuses: number[] = []
        for(let index = 0; index < 3; index++){
            const res = await request(url, {method: "POST", headers: {"content-type": "application/json", "x-agent-gate-run-id": "broken-otlp"}, body: JSON.stringify({model: "m", messages: [{role: "user", content: "again"}]})})
            await res.body.dump()
            statuses.push(res.statusCode)
        }
        expect(statuses).toEqual([200, 200, 403])
        expect(stats.failOpen).toBe(0)
    })
})
