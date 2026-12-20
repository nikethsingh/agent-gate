import {describe, it, expect} from "vitest"
import zlib from "node:zlib"
import * as openaiChat from "../../src/proxy/dialects/openai-chat.ts"
import {defaultPolicy} from "../../src/core/policy.ts"
import type {Verdict} from "../../src/core/events.ts"
import {callEvents, fixture, fixtureCase} from "../helpers/fixtures.ts"

const config = defaultPolicy().identity

const observeChunks = (name: string, split: (raw: Buffer)=>Buffer[], headers?: Record<string, string>)=>{
    const item = fixture("openai-chat", name)
    const pre = openaiChat.toPreCall({body: item.request, headers: item.meta.headers, ts: 1, stepId: "s1", config})
    const observer = openaiChat.observe({pre, headers: headers ?? item.meta.responseHeaders, started: 1})
    for(const chunk of split(item.response)){
        observer.push(chunk)
    }
    return observer.finish({status: item.meta.status, ok: item.meta.status === 200, ts: 5})
}

const whole = (raw: Buffer)=>[raw]
const bytes = (raw: Buffer)=>[...raw].map((byte)=>Buffer.from([byte]))

const verdict: Verdict = {
    detector: "exact_loop",
    level: "triggered",
    signal: "request_fingerprint",
    scope: "run",
    key: "trace:47d530ae9e67c0cafa2d2c1a5042ae17",
    runKey: "trace:47d530ae9e67c0cafa2d2c1a5042ae17",
    sessionKey: null,
    agent: "sp:abc",
    stepId: "f1d66f7e7a43a70e",
    firstBadStep: "cd733aa138a79d28",
    ts: 1,
    degraded: false,
    missing: [],
    summary: "the same request was sent 3 times",
    evidence: {occurrences: 3}
}

describe("openai-chat dialect: requests", ()=>{
    it("maps a recorded plain request to a pre-call event", ()=>{
        const {pre} = callEvents(fixture("openai-chat", "plain-chat"), 10)
        expect(pre).toMatchObject({kind: "pre_call", dialect: "openai-chat", model: "llama3.2:3b", toolSteps: [], missing: []})
        expect(pre.fingerprint).toMatch(/^[0-9a-f]{16}$/)
    })

    it("judges only POSTs to a chat completions path", ()=>{
        expect(openaiChat.matches("POST", "/v1/chat/completions")).toBe(true)
        expect(openaiChat.matches("POST", "/openai/v1/chat/completions/")).toBe(true)
        expect(openaiChat.matches("GET", "/v1/chat/completions")).toBe(false)
        expect(openaiChat.matches("POST", "/v1/embeddings")).toBe(false)
    })

    it("reads the recorded tool loop: three lookup_order calls with the same arguments and the same empty result", ()=>{
        const requests = fixtureCase("openai-chat", "tool-loop")
        const last = callEvents(requests[requests.length - 1]!, 1).pre
        expect(last.toolSteps).toHaveLength(3)
        const steps = last.toolSteps!
        expect(new Set(steps.map((step)=>step.name))).toEqual(new Set(["lookup_order"]))
        expect(new Set(steps.map((step)=>step.argsHash)).size).toBe(1)
        expect(new Set(steps.map((step)=>step.resultHash)).size).toBe(1)
        expect(steps.every((step)=>step.resultHash !== null && step.id.startsWith("call_"))).toBe(true)
    })

    it("sees the polling agent's results change on every call", ()=>{
        const requests = fixtureCase("openai-chat", "tool-poll")
        const last = callEvents(requests[requests.length - 1]!, 1).pre
        expect(last.toolSteps).toHaveLength(4)
        expect(new Set(last.toolSteps!.map((step)=>step.argsHash)).size).toBe(1)
        expect(new Set(last.toolSteps!.map((step)=>step.resultHash)).size).toBe(4)
    })

    it("reads tool history the same way from the streamed recording", ()=>{
        const requests = fixtureCase("openai-chat", "tool-loop-streamed")
        const steps = callEvents(requests[requests.length - 1]!, 1).pre.toolSteps!
        expect(steps).toHaveLength(3)
        expect(new Set(steps.map((step)=>`${step.argsHash}|${step.resultHash}`)).size).toBe(1)
    })

    it("fingerprints the draft loop: all thirteen requests are identical, and a chat turn differs", ()=>{
        const prints = fixtureCase("openai-chat", "draft-loop").map((item, index)=>callEvents(item, index).pre.fingerprint)
        expect(prints).toHaveLength(13)
        expect(new Set(prints).size).toBe(1)
        expect(callEvents(fixture("openai-chat", "chat-turns"), 0).pre.fingerprint).not.toBe(prints[0])
    })

    it("canonicalises tool arguments, so key order does not matter", ()=>{
        const body = (args: string)=>Buffer.from(JSON.stringify({model: "m", messages: [{role: "assistant", content: "", tool_calls: [{id: "c1", type: "function", function: {name: "f", arguments: args}}]}, {role: "tool", tool_call_id: "c1", content: "[]"}]}))
        const first = openaiChat.toPreCall({body: body("{\"a\":1,\"b\":2}"), headers: {}, ts: 1, stepId: "s", config}).toolSteps![0]
        const second = openaiChat.toPreCall({body: body("{\"b\":2, \"a\":1}"), headers: {}, ts: 1, stepId: "s", config}).toolSteps![0]
        expect(first?.argsHash).toBe(second?.argsHash)
    })

    it("throws on a body it cannot read, so the proxy can forward it unjudged", ()=>{
        expect(()=>openaiChat.toPreCall({body: Buffer.from("not json"), headers: {}, ts: 1, stepId: "s", config})).toThrow()
        expect(()=>openaiChat.toPreCall({body: Buffer.from("{\"model\":\"m\"}"), headers: {}, ts: 1, stepId: "s", config})).toThrow()
    })
})

describe("openai-chat dialect: responses", ()=>{
    it("reads usage from a plain response", ()=>{
        expect(observeChunks("plain-chat", whole).usage).toEqual({inputTokens: 35, outputTokens: 3, cachedInputTokens: 15})
    })

    it("reads usage from the last chunk of a stream that asked for it, however the bytes are split", ()=>{
        expect(observeChunks("plain-chat-streamed-usage", whole).usage).toEqual({inputTokens: 35, outputTokens: 3, cachedInputTokens: 34})
        expect(observeChunks("plain-chat-streamed-usage", bytes).usage).toEqual({inputTokens: 35, outputTokens: 3, cachedInputTokens: 34})
    })

    it("reports no usage when a stream never sends it", ()=>{
        const post = observeChunks("plain-chat-streamed", whole)
        expect(post.usage).toBeNull()
        expect(post.ok).toBe(true)
    })

    it("reads usage from a gzip-encoded copy of a recorded response", ()=>{
        const post = observeChunks("plain-chat", (raw)=>[zlib.gzipSync(raw)], {"content-type": "application/json", "content-encoding": "gzip"})
        expect(post.usage).toEqual({inputTokens: 35, outputTokens: 3, cachedInputTokens: 15})
    })

    it("carries the provider's error status with no usage", ()=>{
        const post = observeChunks("unknown-model-404", whole)
        expect(post).toMatchObject({status: 404, ok: false, usage: null})
    })

    it("gives up on bodies larger than its limit without failing", ()=>{
        const item = fixture("openai-chat", "plain-chat")
        const pre = openaiChat.toPreCall({body: item.request, headers: {}, ts: 1, stepId: "s", config})
        const observer = openaiChat.observe({pre, headers: item.meta.responseHeaders, started: 1, maxBytes: 10})
        observer.push(item.response)
        expect(observer.finish({status: 200, ok: true, ts: 2}).usage).toBeNull()
    })
})

describe("openai-chat dialect: refusal", ()=>{
    it("imitates the recorded error shape with a status and header the client will not retry", ()=>{
        const recorded = JSON.parse(fixture("openai-chat", "unknown-model-404").response.toString("utf8"))
        const response = openaiChat.refusal(verdict)
        const body = JSON.parse(response.body.toString("utf8"))
        expect(Object.keys(body)).toEqual(Object.keys(recorded))
        for(const key of Object.keys(recorded.error)){
            expect(body.error).toHaveProperty(key)
        }
        expect(response.status).toBe(403)
        expect(response.headers["x-should-retry"]).toBe("false")
        expect(response.headers["content-type"]).toBe("application/json")
        expect(body.error.type).toBe("agent_gate_stop")
        expect(body.error.message).toContain("trace:47d530ae9e67c0cafa2d2c1a5042ae17")
        expect(body.error.agent_gate).toMatchObject({detector: "exact_loop", first_bad_step: "cd733aa138a79d28"})
    })
})
