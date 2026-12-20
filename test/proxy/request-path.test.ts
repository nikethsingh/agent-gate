import {describe, it, expect, afterEach, vi} from "vitest"
import {request} from "undici"
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import https from "node:https"
import os from "node:os"
import path from "node:path"
import type {AddressInfo} from "node:net"
import {buildProxy} from "../../src/proxy/server.ts"
import {createCore} from "../../src/core/core.ts"
import {parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import {transportWarnings} from "../../src/cli/proxy.ts"
import type {Alert} from "../../src/notify/alert.ts"
import {fixture, fixtureCase} from "../helpers/fixtures.ts"
import {fromFixture, startUpstream, type Scripted} from "../helpers/upstream.ts"

const faults = vi.hoisted(()=>({observe: false, refusal: false}))

vi.mock("../../src/proxy/dialects/openai-chat.ts", async (importOriginal)=>{
    const real = await importOriginal<typeof import("../../src/proxy/dialects/openai-chat.ts")>()
    return {
        ...real,
        observe: (input: Parameters<typeof real.observe>[0])=>{
            const inner = real.observe(input)
            return {
                push: (chunk: Buffer)=>{
                    if(faults.observe){
                        throw new SyntaxError("observer broke")
                    }
                    inner.push(chunk)
                },
                finish: inner.finish
            }
        },
        refusal: (verdict: Parameters<typeof real.refusal>[0])=>{
            if(faults.refusal){
                throw new TypeError("refusal broke")
            }
            return real.refusal(verdict)
        }
    }
})

const closers: (()=>Promise<void>)[] = []

afterEach(async ()=>{
    faults.observe = false
    faults.refusal = false
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

const proxyFor = async (upstreamUrl: string, policy: PolicyInput = {})=>{
    const parsed = parsePolicy(policy)
    const alerts: Alert[] = []
    const logs: string[] = []
    const {app, stats} = buildProxy({upstream: upstreamUrl, core: createCore({policy: parsed}), identity: parsed.identity, notify: (alert)=>alerts.push(alert), log: (label, data)=>logs.push(`${label} ${JSON.stringify(data)}`)})
    await app.listen({port: 0, host: "127.0.0.1"})
    closers.push(()=>app.close())
    return {url: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, stats, alerts, logs}
}

const harness = async (script: (index: number)=>Scripted, policy: PolicyInput = {})=>{
    const upstream = await startUpstream((index)=>script(index))
    closers.push(upstream.close)
    return {upstream, ...(await proxyFor(upstream.url, policy))}
}

const post = async (url: string, body: Buffer, headers: Record<string, string> = {})=>{
    const res = await request(url, {method: "POST", headers: {"content-type": "application/json", ...headers}, body})
    return {status: res.statusCode, bytes: Buffer.from(await res.body.arrayBuffer())}
}

describe("failing open on Agent Gate's own faults", ()=>{
    it("keeps a stream exact when the usage reader throws", async ()=>{
        faults.observe = true
        const item = fixture("openai-chat", "plain-chat-streamed-usage")
        const h = await harness(()=>fromFixture(item))
        const res = await post(`${h.url}/v1/chat/completions`, item.request, {traceparent: "00-55555555555555555555555555555555-2222222222222222-01"})
        expect(res.bytes.equals(item.response)).toBe(true)
        expect(h.stats.failOpen).toBe(1)
        expect(h.alerts[0]).toMatchObject({detector: "agent_gate_fail_open", key: "observe"})
    })

    it("forwards the call when building the refusal throws", async ()=>{
        faults.refusal = true
        const calls = fixtureCase("openai-chat", "draft-loop")
        const h = await harness((index)=>fromFixture(calls[index]!), {actions: {exact_loop: {triggered: "stop"}}})
        const statuses: number[] = []
        for(const item of calls.slice(0, 3)){
            statuses.push((await post(`${h.url}/v1/chat/completions`, item.request, {traceparent: String(item.meta.headers.traceparent)})).status)
        }
        expect(statuses).toEqual([200, 200, 200])
        expect(h.upstream.received).toHaveLength(3)
        expect(h.stats.failOpen).toBe(1)
        expect(h.logs.some((line)=>line.includes("\"stage\":\"refuse\""))).toBe(true)
    })

    it("judges bodies with a null user and object-valued tool arguments instead of failing open", async ()=>{
        const item = fixture("openai-chat", "plain-chat")
        const h = await harness(()=>fromFixture(item))
        const body = {...item.body, user: null, messages: [...(item.body.messages as unknown[]), {role: "assistant", content: "", tool_calls: [{id: "c1", type: "function", function: {name: "f", arguments: {a: 1}}}]}, {role: "tool", tool_call_id: "c1", content: "ok"}]}
        await post(`${h.url}/v1/chat/completions`, Buffer.from(JSON.stringify(body)))
        expect(h.stats).toMatchObject({judged: 1, failOpen: 0})
    })
})

describe("passthrough under pressure", ()=>{
    it("delivers a large stream exactly to a client that reads slowly", async ()=>{
        const chunks = Array.from({length: 120}, (_, index)=>Buffer.from(`data: {"i":${index},"pad":"${"x".repeat(65536)}"}\n\n`))
        const item = fixture("openai-chat", "plain-chat-streamed")
        const h = await harness(()=>({status: 200, headers: {"content-type": "text/event-stream"}, chunks}))
        const received = await new Promise<Buffer>((resolve, reject)=>{
            const req = http.request(`${h.url}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json"}}, (res)=>{
                const parts: Buffer[] = []
                res.on("data", (chunk: Buffer)=>{
                    parts.push(chunk)
                    res.pause()
                    setTimeout(()=>res.resume(), 2)
                })
                res.on("end", ()=>resolve(Buffer.concat(parts)))
                res.on("error", reject)
            })
            req.on("error", reject)
            req.end(item.request)
        })
        expect(received.equals(Buffer.concat(chunks))).toBe(true)
    }, 30000)

    it("aborts the upstream call when the client gives up before the upstream answers", async ()=>{
        const item = fixture("openai-chat", "plain-chat")
        const h = await harness(()=>({...fromFixture(item), headerDelayMs: 400}))
        const controller = new AbortController()
        const pending = request(`${h.url}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", traceparent: "00-66666666666666666666666666666666-2222222222222222-01"}, body: item.request, signal: controller.signal}).catch((error: unknown)=>error)
        await new Promise((resolve)=>setTimeout(resolve, 100))
        controller.abort()
        await pending
        await new Promise((resolve)=>setTimeout(resolve, 500))
        expect(h.upstream.received[0]!.closedEarly).toBe(true)
        expect(h.stats.upstreamErrors).toBe(0)
    })
})

describe("upstream TLS", ()=>{
    it("refuses an upstream whose certificate it cannot verify", async ()=>{
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-gate-tls-"))
        execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=127.0.0.1"], {stdio: "ignore"})
        let reached = 0
        const server = https.createServer({key: fs.readFileSync(path.join(dir, "key.pem")), cert: fs.readFileSync(path.join(dir, "cert.pem"))}, (req, res)=>{
            reached++
            res.end("{}")
        })
        await new Promise<void>((resolve)=>server.listen(0, "127.0.0.1", ()=>resolve()))
        closers.push(()=>new Promise<void>((resolve)=>server.close(()=>resolve())))
        fs.rmSync(dir, {recursive: true, force: true})
        const h = await proxyFor(`https://127.0.0.1:${(server.address() as AddressInfo).port}`)
        const res = await post(`${h.url}/v1/chat/completions`, fixture("openai-chat", "plain-chat").request)
        expect(res.status).toBe(502)
        expect(reached).toBe(0)
        expect(h.logs.some((line)=>line.includes("upstream error=>"))).toBe(true)
    })
})

describe("transport warnings", ()=>{
    it("warns about an open listener without a caller token and about plain HTTP off the machine", ()=>{
        expect(transportWarnings("127.0.0.1", "http://127.0.0.1:11434", undefined)).toEqual([])
        expect(transportWarnings("0.0.0.0", "https://api.openai.com", undefined)).toHaveLength(1)
        expect(transportWarnings("0.0.0.0", "https://api.openai.com", "set")).toEqual([])
        expect(transportWarnings("127.0.0.1", "http://10.0.0.5:8000", undefined)).toHaveLength(1)
    })
})
