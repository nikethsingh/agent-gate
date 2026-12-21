import {describe, it, expect} from "vitest"
import {parseBaggage, parseTraceparent, resolveIdentity} from "../../src/core/identity.ts"
import {defaultPolicy} from "../../src/core/policy.ts"
import {callEvents, fixture, fixtureCase} from "../helpers/fixtures.ts"

const config = defaultPolicy().identity

describe("run identity", ()=>{
    it("takes the run key from traceparent and the session from baggage, as recorded", ()=>{
        const item = fixture("openai-chat", "trace-headers")
        const {pre} = callEvents(item, 1000)
        expect(pre.runKey).toBe("trace:4bf92f3577b34da6a3ce929d0e0e4736")
        expect(pre.runKeySource).toBe("traceparent")
        expect(pre.sessionKey).toBe("session_fixture01")
        expect(pre.stepId).toBe("00f067aa0ba902b7")
    })

    it("keeps every call of the draft looping flow on one run key and one agent", ()=>{
        const calls = fixtureCase("openai-chat", "draft-loop").map((item, index)=>callEvents(item, 1000 + index).pre)
        expect(calls).toHaveLength(13)
        expect(new Set(calls.map((call)=>call.runKey)).size).toBe(1)
        expect(calls[0]?.runKeySource).toBe("traceparent")
        expect(new Set(calls.map((call)=>call.agent)).size).toBe(1)
        expect(calls[0]?.agentSource).toBe("system_prompt")
        expect(calls[0]?.sessionKey).toBeNull()
    })

    it("reads the draft session id from the chat path's baggage", ()=>{
        const streamed = fixtureCase("openai-chat", "chat-turns").find((item)=>item.meta.headers.baggage !== undefined)
        expect(streamed).toBeDefined()
        const {pre} = callEvents(streamed!, 1000)
        expect(pre.sessionKey).toMatch(/^session_/)
        expect(pre.runKeySource).toBe("traceparent")
    })

    it("takes the run header over baggage and the trace, and the baggage run id over the trace", ()=>{
        const item = fixture("openai-chat", "trace-headers")
        const base = {...item.meta.headers}
        const all = callEvents(item, 1, {...base, baggage: "agent_gate.run_id=job-7", "x-agent-gate-run-id": "run-42"}).pre
        expect([all.runKey, all.runKeySource]).toEqual(["hdr:run-42", "header"])
        const noHeader = callEvents(item, 1, {...base, baggage: "agent_gate.run_id=job-7"}).pre
        expect([noHeader.runKey, noHeader.runKeySource]).toEqual(["bag:job-7", "baggage"])
    })

    it("falls back to a run header or baggage, then the user field, then the prefix hash", ()=>{
        const item = fixture("openai-chat", "trace-headers")
        const base = {...item.meta.headers}
        delete base.traceparent
        const fromBaggage = callEvents(item, 1, {...base, baggage: "agent_gate.run_id=job-7,session.id=s1"}).pre
        expect([fromBaggage.runKey, fromBaggage.runKeySource]).toEqual(["bag:job-7", "baggage"])
        const fromHeader = callEvents(item, 1, {...base, "x-agent-gate-run-id": "run-42"}).pre
        expect([fromHeader.runKey, fromHeader.runKeySource]).toEqual(["hdr:run-42", "header"])
        const fromUser = callEvents(item, 1, base).pre
        expect(fromUser.runKeySource).toBe("user")
        expect(fromUser.runKey).toMatch(/^user:[0-9a-f]{16}$/)
        expect(fromUser.runKey).not.toContain("fixture-user-1")
        const plain = callEvents(fixture("openai-chat", "plain-chat"), 1).pre
        expect(plain.runKeySource).toBe("prefix_hash")
        expect(plain.runKey).toMatch(/^prefix:[0-9a-f]{16}$/)
    })

    it("lets a client header or baggage name the agent", ()=>{
        const item = fixture("openai-chat", "plain-chat")
        expect(callEvents(item, 1, {...item.meta.headers, "x-agent-gate-agent": "support_bot"}).pre.agent).toBe("support_bot")
        expect(callEvents(item, 1, {...item.meta.headers, baggage: "agent_gate.agent=drafter"}).pre).toMatchObject({agent: "drafter", agentSource: "baggage"})
    })

    it("rejects malformed traceparent values", ()=>{
        expect(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01")).toBeNull()
        expect(parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01")).toBeNull()
        expect(parseTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")).toBeNull()
        expect(parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra")).toBeNull()
        expect(parseTraceparent("not a trace")).toBeNull()
        expect(parseTraceparent("00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01")).toEqual({traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7"})
    })

    it("parses baggage members with properties and percent-encoding", ()=>{
        expect(parseBaggage("session.id=a%20b;prop=1, customer.id = C1 ,bad,=x")).toEqual({"session.id": "a b", "customer.id": "C1"})
    })

    it("gives the same agent id when only the reference data after the first paragraph changes", ()=>{
        const make = (system: string)=>resolveIdentity({headers: {}, user: null, systemPrompt: system, firstUser: "hi", config})
        expect(make("You are a drafting agent.\n\n[data A]").agent).toBe(make("You are a drafting agent.\n\n[data B]").agent)
        expect(make("You are a drafting agent.").agent).not.toBe(make("You are a verifier.").agent)
    })
})
