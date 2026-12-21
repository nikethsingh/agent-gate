import {describe, it, expect, afterEach} from "vitest"
import fs from "node:fs"
import {request} from "undici"
import type {AddressInfo} from "node:net"
import {buildSidecar, type CancelPayload, type CancelTarget} from "../../src/sidecar/server.ts"
import {createCore} from "../../src/core/core.ts"
import {parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import {collectSpans, mapSpans, toolCallOf, isToolSpan} from "../../src/spans/otlp.ts"
import type {Alert} from "../../src/notify/alert.ts"

const closers: (()=>Promise<void>)[] = []

afterEach(async ()=>{
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

const documents = (framework: string)=>fs.readFileSync(`fixtures/otlp-spans/${framework}/spans.jsonl`, "utf8").split("\n").filter(Boolean).map((line)=>JSON.parse(line) as Record<string, unknown>)

const start = async (policy: PolicyInput, cancelUrl: string | null = "http://harness/cancel", send?: (target: CancelTarget, payload: CancelPayload)=>Promise<number>)=>{
    const alerts: Alert[] = []
    const cancels: CancelPayload[] = []
    const sidecar = buildSidecar({
        core: createCore({policy: parsePolicy(policy)}),
        notify: (alert)=>alerts.push(alert),
        log: ()=>{},
        cancel: ()=>cancelUrl ? {url: cancelUrl} : null,
        send: send ?? (async (target, payload)=>{
            cancels.push(payload)
            return 200
        })
    })
    await sidecar.app.listen({port: 0, host: "127.0.0.1"})
    closers.push(()=>sidecar.app.close())
    return {url: `http://127.0.0.1:${(sidecar.app.server.address() as AddressInfo).port}`, sidecar, alerts, cancels}
}

const post = async (url: string, body: unknown, type = "application/json")=>{
    const res = await request(`${url}/v1/traces`, {method: "POST", headers: {"content-type": type}, body: typeof body === "string" ? body : JSON.stringify(body)})
    return {status: res.statusCode, body: await res.body.json() as Record<string, unknown>}
}

const stopLoops: PolicyInput = {actions: {exact_loop: {triggered: "stop"}}}

describe("span mapping across frameworks", ()=>{
    for(const framework of ["openai-agents", "pydantic-ai", "strands", "langchain-traceloop", "langchain-openinference", "langchain-traceloop-loop", "strands-loop"]){
        it(`reads model calls and tool calls from ${framework}`, ()=>{
            const mapped = mapSpans(collectSpans(documents(framework)))
            expect(mapped.modelSpans).toBeGreaterThan(0)
            expect(mapped.toolSpans).toBeGreaterThan(0)
            const tools = collectSpans(documents(framework)).filter(isToolSpan).map(toolCallOf)
            expect(tools.every((tool)=>tool.name === "check_order")).toBe(true)
            expect(tools.some((tool)=>tool.argsHash !== null && tool.resultHash !== null)).toBe(true)
        })
    }

    it("hashes the same tool result the same way whatever wrapper a framework puts round it", ()=>{
        const result = (framework: string)=>collectSpans(documents(framework)).filter(isToolSpan).map(toolCallOf).find((tool)=>tool.resultHash !== null && tool.error !== true)?.resultHash
        const hashes = new Set(["openai-agents", "pydantic-ai", "strands", "langchain-traceloop", "langchain-openinference"].map(result))
        expect(hashes.size).toBe(1)
    })
})

describe("sidecar", ()=>{
    it("stops a recorded OpenAI Agents SDK loop through the cancel contract", async ()=>{
        const {url, sidecar, cancels} = await start(stopLoops)
        for(const document of documents("openai-agents")){
            expect((await post(url, document)).status).toBe(200)
        }
        await new Promise((resolve)=>setTimeout(resolve, 20))
        expect(sidecar.stats.stopped).toBeGreaterThan(0)
        expect(cancels.length).toBe(1)
        expect(cancels[0]).toMatchObject({detector: "exact_loop", level: "triggered"})
        expect(cancels[0]?.run_key.startsWith("trace:")).toBe(true)
        expect(cancels[0]?.trace_id).toMatch(/^[0-9a-f]{32}$/)
    })

    for(const framework of ["pydantic-ai", "langchain-traceloop-loop", "strands-loop"]){
        it(`stops a recorded ${framework} loop through the cancel contract`, async ()=>{
            const {url, cancels} = await start(stopLoops)
            for(const document of documents(framework)){
                await post(url, document)
            }
            await new Promise((resolve)=>setTimeout(resolve, 20))
            expect(cancels.length).toBe(1)
            expect(cancels[0]?.detector).toBe("exact_loop")
        })
    }

    it("judges a trace that arrives in several batches once per model call", async ()=>{
        const {url, sidecar} = await start({})
        const spans = documents("pydantic-ai")
        for(const document of spans){
            await post(url, document)
        }
        const judged = sidecar.stats.judged
        for(const document of spans){
            await post(url, document)
        }
        expect(sidecar.stats.judged).toBe(judged)
        expect(judged).toBe(6)
    })

    it("escalates when the cancel endpoint fails", async ()=>{
        const {url, alerts, sidecar} = await start(stopLoops, "http://harness/cancel", async ()=>503)
        for(const document of documents("pydantic-ai")){
            await post(url, document)
        }
        await new Promise((resolve)=>setTimeout(resolve, 20))
        expect(sidecar.stats.cancelsFailed).toBe(1)
        expect(alerts.some((alert)=>alert.severity === "critical" && alert.summary.startsWith("Could not cancel the run"))).toBe(true)
    })

    it("only warns when no cancel endpoint is configured", async ()=>{
        const {url, cancels, sidecar} = await start(stopLoops, null)
        for(const document of documents("pydantic-ai")){
            await post(url, document)
        }
        expect(sidecar.stats.stopped).toBeGreaterThan(0)
        expect(cancels).toEqual([])
    })

    it("reads gzip bodies, as the Collector's otlphttp exporter sends them", async ()=>{
        const {gzipSync} = await import("node:zlib")
        const {url, cancels} = await start(stopLoops)
        for(const document of documents("pydantic-ai")){
            const res = await request(`${url}/v1/traces`, {method: "POST", headers: {"content-type": "application/json", "content-encoding": "gzip"}, body: gzipSync(Buffer.from(JSON.stringify(document)))})
            expect(res.statusCode).toBe(200)
            await res.body.dump()
        }
        await new Promise((resolve)=>setTimeout(resolve, 20))
        expect(cancels.length).toBe(1)
    })

    it("refuses protobuf with a hint and bad JSON with a 400", async ()=>{
        const {url} = await start({})
        const proto = await post(url, "\u0000\u0001", "application/x-protobuf")
        expect(proto.status).toBe(415)
        expect(String(proto.body.message)).toContain("encoding: json")
        expect((await post(url, "{not json")).status).toBe(400)
    })
})

describe("proxy and span mode sharing one state", ()=>{
    it("refuses a proxied call for a run that was stopped from its spans", async ()=>{
        const {buildProxy} = await import("../../src/proxy/server.ts")
        const core = createCore({policy: parsePolicy(stopLoops)})
        const sidecar = buildSidecar({core, log: ()=>{}, cancel: ()=>null})
        for(const document of documents("openai-agents")){
            sidecar.ingest([document])
        }
        const denied = core.denied()
        expect(denied[0]?.key.startsWith("trace:")).toBe(true)
        const traceId = (denied[0]?.key as string).slice(6)
        const policy = parsePolicy(stopLoops)
        const at = (denied[0]?.since as number) + 1000
        const {app} = buildProxy({upstream: "http://127.0.0.1:1", core, identity: policy.identity, log: ()=>{}, now: ()=>at})
        closers.push(()=>app.close())
        const res = await app.inject({method: "POST", url: "/v1/chat/completions", headers: {"content-type": "application/json", traceparent: `00-${traceId}-00f067aa0ba902b7-01`}, payload: JSON.stringify({model: "m", messages: [{role: "user", content: "hi"}]})})
        expect(res.statusCode).toBe(403)
        expect(JSON.parse(res.body).error.agent_gate.detector).toBe("exact_loop")
    })
})
