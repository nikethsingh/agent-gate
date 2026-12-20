import {describe, it, expect, afterEach} from "vitest"
import {request} from "undici"
import zlib from "node:zlib"
import http from "node:http"
import type {AddressInfo} from "node:net"
import OpenAI from "openai"
import {buildProxy, type ProxyOptions} from "../../src/proxy/server.ts"
import {createCore, type Core} from "../../src/core/core.ts"
import {parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import type {Alert} from "../../src/notify/alert.ts"
import {fixture, fixtureCase} from "../helpers/fixtures.ts"
import {fromFixture, startUpstream, type Scripted} from "../helpers/upstream.ts"

const fakeKey = "sk-" + "Zz9".repeat(8)
const promoted: PolicyInput = {actions: {exact_loop: {triggered: "stop"}}}
const closers: (()=>Promise<void>)[] = []

afterEach(async ()=>{
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

type Harness = {
    proxy: string
    upstream: Awaited<ReturnType<typeof startUpstream>>
    alerts: Alert[]
    records: Record<string, unknown>[]
    logs: string[]
    stats: ReturnType<typeof buildProxy>["stats"]
    core: Core
}

const harness = async (script: (index: number)=>Scripted, setup: {policy?: PolicyInput, core?: Core, options?: Partial<ProxyOptions>} = {})=>{
    const upstream = await startUpstream((index)=>script(index))
    closers.push(upstream.close)
    const alerts: Alert[] = []
    const records: Record<string, unknown>[] = []
    const logs: string[] = []
    const policy = parsePolicy(setup.policy ?? {})
    const core = setup.core ?? createCore({policy})
    const {app, stats} = buildProxy({
        upstream: upstream.url,
        core,
        identity: policy.identity,
        notify: (alert)=>alerts.push(alert),
        record: (entry)=>records.push(entry),
        log: (label, data)=>logs.push(`${label} ${JSON.stringify(data)}`),
        ...setup.options
    })
    await app.listen({port: 0, host: "127.0.0.1"})
    closers.push(()=>app.close())
    const port = (app.server.address() as AddressInfo).port
    return {proxy: `http://127.0.0.1:${port}`, upstream, alerts, records, logs, stats, core} as Harness
}

const post = async (url: string, body: Buffer, headers: Record<string, string>)=>{
    const res = await request(url, {method: "POST", headers: {"content-type": "application/json", ...headers}, body})
    const bytes = Buffer.from(await res.body.arrayBuffer())
    return {status: res.statusCode, headers: res.headers, bytes}
}

const clientHeaders = (item: ReturnType<typeof fixture>)=>{
    const headers: Record<string, string> = {authorization: `Bearer ${fakeKey}`}
    for(const name of ["traceparent", "baggage", "user-agent"]){
        const value = item.meta.headers[name]
        if(typeof value === "string"){
            headers[name] = value
        }
    }
    return headers
}

const leaks = (h: Harness)=>JSON.stringify([h.alerts, h.records, h.logs]).includes(fakeKey)

describe("proxy passthrough", ()=>{
    it("forwards a recorded call and its response byte for byte, keys and trace headers included", async ()=>{
        const item = fixture("openai-chat", "trace-headers")
        const h = await harness(()=>fromFixture(item))
        const res = await post(`${h.proxy}/v1/chat/completions`, item.request, clientHeaders(item))
        expect(res.status).toBe(200)
        expect(res.bytes.equals(item.response)).toBe(true)
        expect(res.headers["content-type"]).toBe("application/json")
        const seen = h.upstream.received[0]!
        expect(seen.body.equals(item.request)).toBe(true)
        expect(seen.headers.authorization).toBe(`Bearer ${fakeKey}`)
        expect(seen.headers.traceparent).toBe(item.meta.headers.traceparent)
        expect(seen.headers.baggage).toBe(item.meta.headers.baggage)
        expect(h.stats.judged).toBe(1)
        expect(h.core.runSnapshot("trace:4bf92f3577b34da6a3ce929d0e0e4736", Date.now())).toMatchObject({modelCalls: 1, inputTokens: 35, outputTokens: 3})
        expect(leaks(h)).toBe(false)
    })

    it("streams chunks to the client as they arrive, and reads usage at the end", async ()=>{
        const item = fixture("openai-chat", "plain-chat-streamed-usage")
        let release = ()=>{}
        const hold = new Promise<void>((resolve)=>{
            release = resolve
        })
        const h = await harness(()=>({...fromFixture(item), hold}))
        const res = await request(`${h.proxy}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", traceparent: "00-11111111111111111111111111111111-2222222222222222-01"}, body: item.request})
        const parts: Buffer[] = []
        const reader = res.body[Symbol.asyncIterator]()
        const first = await reader.next()
        parts.push(first.value as Buffer)
        expect(Buffer.concat(parts).toString("utf8")).toContain("chat.completion.chunk")
        expect(h.upstream.received).toHaveLength(1)
        release()
        for(let next = await reader.next(); !next.done; next = await reader.next()){
            parts.push(next.value as Buffer)
        }
        expect(Buffer.concat(parts).equals(item.response)).toBe(true)
        expect(res.headers["content-type"]).toBe("text/event-stream")
        expect(h.core.runSnapshot("trace:11111111111111111111111111111111", Date.now())).toMatchObject({inputTokens: 35, outputTokens: 3})
    })

    it("drops hop-by-hop headers and its own token, and keeps everything else", async ()=>{
        const item = fixture("openai-chat", "plain-chat")
        const h = await harness(()=>fromFixture(item))
        await new Promise<void>((resolve, reject)=>{
            const req = http.request(`${h.proxy}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", "connection": "keep-alive, x-hop", "x-hop": "1", "te": "trailers", "x-agent-gate-token": "abc", "x-custom": "kept"}}, (res)=>{
                res.resume()
                res.on("end", ()=>resolve())
            })
            req.on("error", reject)
            req.end(item.request)
        })
        const seen = h.upstream.received[0]!.headers
        expect(seen["x-hop"]).toBeUndefined()
        expect(seen.te).toBeUndefined()
        expect(seen["x-agent-gate-token"]).toBeUndefined()
        expect(seen["x-custom"]).toBe("kept")
        expect(seen.host).toBe(new URL(h.upstream.url).host)
    })

    it("passes other paths through unjudged", async ()=>{
        const h = await harness(()=>({status: 200, headers: {"content-type": "application/json"}, chunks: [Buffer.from("{\"data\":[]}")]}))
        const models = await request(`${h.proxy}/v1/models?limit=2`)
        expect(await models.body.text()).toBe("{\"data\":[]}")
        const body = Buffer.from("{\"model\":\"nomic-embed-text\",\"input\":\"hi\"}")
        await post(`${h.proxy}/v1/embeddings`, body, {})
        expect(h.upstream.received.map((r)=>`${r.method} ${r.url}`)).toEqual(["GET /v1/models?limit=2", "POST /v1/embeddings"])
        expect(h.upstream.received[1]!.body.equals(body)).toBe(true)
        expect(h.stats).toMatchObject({passthrough: 2, judged: 0})
    })

    it("forwards a gzip-encoded response unchanged and still reads its usage", async ()=>{
        const item = fixture("openai-chat", "plain-chat")
        const gz = zlib.gzipSync(item.response)
        const h = await harness(()=>({status: 200, headers: {"content-type": "application/json", "content-encoding": "gzip"}, chunks: [gz]}))
        const res = await post(`${h.proxy}/v1/chat/completions`, item.request, {traceparent: "00-33333333333333333333333333333333-2222222222222222-01"})
        expect(res.bytes.equals(gz)).toBe(true)
        expect(h.core.runSnapshot("trace:33333333333333333333333333333333", Date.now())).toMatchObject({inputTokens: 35})
    })

    it("forwards the provider's own error unchanged", async ()=>{
        const item = fixture("openai-chat", "unknown-model-404")
        const h = await harness(()=>fromFixture(item))
        const res = await post(`${h.proxy}/v1/chat/completions`, item.request, {})
        expect(res.status).toBe(404)
        expect(res.bytes.equals(item.response)).toBe(true)
    })
})

describe("proxy stop", ()=>{
    it("refuses the draft loop at call 3 in the native error shape, and keeps the run refused", async ()=>{
        const calls = fixtureCase("openai-chat", "draft-loop")
        const h = await harness((index)=>fromFixture(calls[index]!), {policy: promoted})
        const statuses: number[] = []
        let refusal: {headers: Record<string, unknown>, body: Record<string, any>} | null = null
        for(const item of calls.slice(0, 5)){
            const res = await post(`${h.proxy}/v1/chat/completions`, item.request, clientHeaders(item))
            statuses.push(res.status)
            if(res.status === 403 && !refusal){
                refusal = {headers: res.headers, body: JSON.parse(res.bytes.toString("utf8"))}
            }
        }
        expect(statuses).toEqual([200, 200, 403, 403, 403])
        expect(h.upstream.received).toHaveLength(2)
        expect(refusal!.headers["x-should-retry"]).toBe("false")
        expect(refusal!.body.error).toMatchObject({type: "agent_gate_stop", code: "run_stopped", param: null})
        expect(refusal!.body.error.agent_gate).toMatchObject({detector: "exact_loop", signal: "request_fingerprint", run_key: "trace:47d530ae9e67c0cafa2d2c1a5042ae17"})
        const critical = h.alerts.filter((alert)=>alert.severity === "critical")
        expect(critical).toHaveLength(1)
        expect(critical[0]).toMatchObject({detector: "exact_loop", action: "stop", run_id: "trace:47d530ae9e67c0cafa2d2c1a5042ae17"})
        expect(h.stats.refused).toBe(3)
        expect(leaks(h)).toBe(false)
    })

    it("is read by the OpenAI SDK as a non-retryable error: one attempt, no retries", async ()=>{
        const calls = fixtureCase("openai-chat", "draft-loop")
        const h = await harness((index)=>fromFixture(calls[index % calls.length]!), {policy: promoted})
        const client = new OpenAI({baseURL: `${h.proxy}/v1`, apiKey: fakeKey, maxRetries: 3})
        const headers = {traceparent: String(calls[0]!.meta.headers.traceparent)}
        const body = calls[1]!.body as any
        for(let index = 0; index < 2; index++){
            await client.chat.completions.create(body, {headers})
        }
        const error = await client.chat.completions.create(body, {headers}).catch((caught: unknown)=>caught)
        expect(error).toBeInstanceOf(OpenAI.PermissionDeniedError)
        expect((error as InstanceType<typeof OpenAI.APIError>).status).toBe(403)
        expect(h.stats.refused).toBe(1)
        expect(h.upstream.received).toHaveLength(2)
    })

    it("lets an operator clear a deny through the admin endpoint", async ()=>{
        const calls = fixtureCase("openai-chat", "draft-loop")
        const h = await harness((index)=>fromFixture(calls[index % calls.length]!), {policy: promoted, options: {adminToken: "admin-test-token"}})
        for(const item of calls.slice(0, 4)){
            await post(`${h.proxy}/v1/chat/completions`, item.request, clientHeaders(item))
        }
        const denied = await request(`${h.proxy}/agent-gate/denied`, {headers: {"x-agent-gate-admin-token": "admin-test-token"}})
        expect(JSON.parse(await denied.body.text()).denied).toHaveLength(1)
        const noToken = await post(`${h.proxy}/agent-gate/clear`, Buffer.from("{\"key\":\"trace:47d530ae9e67c0cafa2d2c1a5042ae17\"}"), {})
        expect(noToken.status).toBe(401)
        const cleared = await post(`${h.proxy}/agent-gate/clear`, Buffer.from("{\"key\":\"trace:47d530ae9e67c0cafa2d2c1a5042ae17\"}"), {"x-agent-gate-admin-token": "admin-test-token"})
        expect(JSON.parse(cleared.bytes.toString("utf8"))).toEqual({cleared: ["run:trace:47d530ae9e67c0cafa2d2c1a5042ae17"]})
        expect(h.records.some((entry)=>entry.type === "audit")).toBe(true)
        const next = await post(`${h.proxy}/v1/chat/completions`, calls[5]!.request, {traceparent: "00-47d530ae9e67c0cafa2d2c1a5042ae17-1234567812345678-01"})
        expect(next.status).toBe(403)
    })

    it("keeps admin endpoints off unless an admin token is set", async ()=>{
        const h = await harness(()=>fromFixture(fixture("openai-chat", "plain-chat")))
        const res = await request(`${h.proxy}/agent-gate/denied`)
        expect(res.statusCode).toBe(404)
        await res.body.dump()
    })
})

describe("proxy failing open", ()=>{
    it("forwards the call unjudged, counts it and alerts when the decision core throws", async ()=>{
        const item = fixture("openai-chat", "trace-headers")
        const real = createCore({policy: parsePolicy({})})
        const broken: Core = {...real, check: ()=>{
            throw new TypeError("state unavailable " + fakeKey)
        }, report: ()=>{
            throw new RangeError("report failed")
        }}
        const h = await harness(()=>fromFixture(item), {core: broken})
        const res = await post(`${h.proxy}/v1/chat/completions`, item.request, clientHeaders(item))
        expect(res.status).toBe(200)
        expect(res.bytes.equals(item.response)).toBe(true)
        expect(h.stats.failOpen).toBe(2)
        expect(h.alerts).toHaveLength(1)
        expect(h.alerts[0]).toMatchObject({detector: "agent_gate_fail_open", severity: "warning", key: "decide"})
        expect(h.logs.some((line)=>line.includes("TypeError"))).toBe(true)
        expect(leaks(h)).toBe(false)
    })

    it("forwards a chat body that is not chat JSON, unjudged, counted as the client's error rather than its own", async ()=>{
        const h = await harness(()=>({status: 400, headers: {"content-type": "application/json"}, chunks: [Buffer.from("{\"error\":{}}")]}))
        const body = Buffer.from("{not json " + fakeKey)
        const res = await post(`${h.proxy}/v1/chat/completions`, body, {})
        expect(res.status).toBe(400)
        expect(h.upstream.received[0]!.body.equals(body)).toBe(true)
        await post(`${h.proxy}/v1/chat/completions`, Buffer.from("{\"model\":\"m\"}"), {})
        expect(h.stats).toMatchObject({unreadable: 2, failOpen: 0, judged: 0})
        expect(h.alerts).toEqual([])
        expect(leaks(h)).toBe(false)
    })

    it("keeps the response exact when a notifier throws", async ()=>{
        const calls = fixtureCase("openai-chat", "draft-loop")
        const h = await harness((index)=>fromFixture(calls[index]!), {policy: promoted, options: {notify: ()=>{
            throw new Error("slack down")
        }}})
        const statuses: number[] = []
        for(const item of calls.slice(0, 3)){
            statuses.push((await post(`${h.proxy}/v1/chat/completions`, item.request, clientHeaders(item))).status)
        }
        expect(statuses).toEqual([200, 200, 403])
    })

    it("answers 502 in the provider's error shape when the upstream is down", async ()=>{
        const policy = parsePolicy({})
        const {app, stats} = buildProxy({upstream: "http://127.0.0.1:9", core: createCore({policy}), identity: policy.identity, log: ()=>{}})
        await app.listen({port: 0, host: "127.0.0.1"})
        closers.push(()=>app.close())
        const port = (app.server.address() as AddressInfo).port
        const item = fixture("openai-chat", "plain-chat")
        const res = await post(`http://127.0.0.1:${port}/v1/chat/completions`, item.request, {})
        expect(res.status).toBe(502)
        expect(JSON.parse(res.bytes.toString("utf8")).error.type).toBe("upstream_error")
        expect(stats.upstreamErrors).toBe(1)
    })
})

describe("proxy limits and access", ()=>{
    it("aborts the upstream call when the client disconnects mid-stream", async ()=>{
        const item = fixture("openai-chat", "plain-chat-streamed-usage")
        const hold = new Promise<void>((resolve)=>setTimeout(resolve, 300))
        const h = await harness(()=>({...fromFixture(item), hold}))
        const controller = new AbortController()
        const res = await request(`${h.proxy}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", traceparent: "00-44444444444444444444444444444444-2222222222222222-01"}, body: item.request, signal: controller.signal})
        const reader = res.body[Symbol.asyncIterator]()
        await reader.next()
        controller.abort()
        await new Promise((resolve)=>setTimeout(resolve, 400))
        expect(h.upstream.received[0]!.closedEarly).toBe(true)
        expect(h.records.find((entry)=>entry.kind === "post_call")).toMatchObject({ok: false})
    })

    it("refuses bodies over its limit with 413 in the provider's error shape", async ()=>{
        const h = await harness(()=>fromFixture(fixture("openai-chat", "plain-chat")), {options: {bodyLimit: 100}})
        const res = await post(`${h.proxy}/v1/chat/completions`, Buffer.alloc(500, 32), {})
        expect(res.status).toBe(413)
        expect(JSON.parse(res.bytes.toString("utf8")).error.type).toBe("agent_gate_error")
        expect(h.upstream.received).toHaveLength(0)
    })

    it("requires the caller token when one is set, and strips it before forwarding", async ()=>{
        const item = fixture("openai-chat", "plain-chat")
        const h = await harness(()=>fromFixture(item), {options: {token: "caller-test-token"}})
        expect((await post(`${h.proxy}/v1/chat/completions`, item.request, {})).status).toBe(401)
        expect((await post(`${h.proxy}/v1/chat/completions`, item.request, {"x-agent-gate-token": "wrong"})).status).toBe(401)
        expect(h.upstream.received).toHaveLength(0)
        expect((await post(`${h.proxy}/v1/chat/completions`, item.request, {"x-agent-gate-token": "caller-test-token"})).status).toBe(200)
        expect(h.upstream.received[0]!.headers["x-agent-gate-token"]).toBeUndefined()
    })

    it("forwards bodies that arrive without a content-type", async ()=>{
        const h = await harness(()=>({status: 200, headers: {}, chunks: [Buffer.from("ok")]}))
        const res = await request(`${h.proxy}/upload`, {method: "PUT", body: Buffer.from("raw bytes")})
        expect(await res.body.text()).toBe("ok")
        expect(h.upstream.received[0]!.body.toString("utf8")).toBe("raw bytes")
    })

    it("joins a path prefix on the upstream URL", async ()=>{
        const item = fixture("openai-chat", "plain-chat")
        const upstream = await startUpstream(()=>fromFixture(item))
        closers.push(upstream.close)
        const policy = parsePolicy({})
        const {app} = buildProxy({upstream: `${upstream.url}/openai/`, core: createCore({policy}), identity: policy.identity, log: ()=>{}})
        await app.listen({port: 0, host: "127.0.0.1"})
        closers.push(()=>app.close())
        const port = (app.server.address() as AddressInfo).port
        await post(`http://127.0.0.1:${port}/v1/chat/completions`, item.request, {})
        expect(upstream.received[0]!.url).toBe("/openai/v1/chat/completions")
    })
})
