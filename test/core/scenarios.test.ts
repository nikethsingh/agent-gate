import {describe, it, expect} from "vitest"
import * as openaiChat from "../../src/proxy/dialects/openai-chat.ts"
import {dialectFor, dialects} from "../../src/proxy/dialects/index.ts"
import {createCore} from "../../src/core/core.ts"
import {defaultPolicy, parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import type {PreCallEvent} from "../../src/core/events.ts"

type Body = Record<string, unknown>
type Headers = Record<string, string>

const traceparent = (n: number)=>`00-${String(n).padStart(32, "a")}-00f067aa0ba902b7-01`

const loopStops: PolicyInput = {actions: {exact_loop: {triggered: "stop"}}}

const firstStop = (bodies: Body[], headers: (index: number)=>Headers, policy: PolicyInput = loopStops)=>{
    const parsed = parsePolicy(policy)
    const core = createCore({policy: parsed})
    for(let index = 0; index < bodies.length; index++){
        const ts = 1000 + index * 1000
        const pre: PreCallEvent = openaiChat.toPreCall({body: Buffer.from(JSON.stringify(bodies[index])), headers: headers(index), ts, stepId: `s${index}`, config: defaultPolicy().identity})
        const decision = core.check(pre)
        if(decision.action === "stop"){
            return index + 1
        }
        const judged = decision.event ?? pre
        core.report({kind: "post_call", ts: ts + 100, stepId: judged.stepId, runKey: judged.runKey, runKeySource: judged.runKeySource, sessionKey: judged.sessionKey, agent: judged.agent, agentSource: judged.agentSource, model: judged.model, fingerprint: judged.fingerprint, status: 200, ok: true, usage: {inputTokens: 100, outputTokens: 10}, durationMs: 100, estimatedInputTokens: judged.estimatedInputTokens})
    }
    return null
}

const toolTurn = (steps: {name: string, args: string, result: string}[])=>{
    const messages: Body[] = [{role: "system", content: "You are an order assistant."}, {role: "user", content: "Is order 42 shipped?"}]
    steps.forEach((step, index)=>{
        messages.push({role: "assistant", content: "", tool_calls: [{id: `call_${index}`, type: "function", function: {name: step.name, arguments: step.args}}]})
        messages.push({role: "tool", tool_call_id: `call_${index}`, content: step.result})
    })
    return {model: "llama3.1:8b", messages}
}

const loopOf = (calls: number, step: (index: number)=>{name: string, args: string, result: string})=>{
    return Array.from({length: calls}, (_, call)=>toolTurn(Array.from({length: call}, (_, index)=>step(index))))
}

const sameStep = ()=>({name: "check_order", args: "{\"order_id\":\"42\"}", result: "{\"status\":\"processing\"}"})
const sameRequest = (calls: number)=>Array.from({length: calls}, ()=>({model: "llama3.1:8b", messages: [{role: "user", content: "Reply with OK."}]}))
const labelled = ()=>({"x-agent-gate-run-id": "order-check-1"})

describe("regression scenarios, with loop stopping turned on as in the sample policy", ()=>{
    it("with the default policy an exact loop is warned about and never stopped", ()=>{
        expect(firstStop(loopOf(30, sameStep), labelled, {})).toBeNull()
        expect(firstStop(sameRequest(30), labelled, {})).toBeNull()
    })

    it("an exact tool loop on a labelled run stops at call 4", ()=>{
        expect(firstStop(loopOf(30, sameStep), labelled)).toBe(4)
    })

    it("an identical request repeated on a labelled run stops at call 3", ()=>{
        expect(firstStop(sameRequest(30), labelled)).toBe(3)
    })

    it("a labelled run whose tracer starts a new trace on every call still stops at call 3", ()=>{
        expect(firstStop(sameRequest(30), (index)=>({...labelled(), traceparent: traceparent(index + 1)}))).toBe(3)
    })

    it("a run labelled only by its trace stops at call 3", ()=>{
        expect(firstStop(sameRequest(30), ()=>({traceparent: traceparent(7)}))).toBe(3)
    })

    it("shadow mode never stops, even an exact loop", ()=>{
        expect(firstStop(loopOf(30, sameStep), labelled, {...loopStops, shadow: true})).toBeNull()
    })

    it("honest polling on a tool listed in ignore_tools is not stopped", ()=>{
        const poll = ()=>({name: "check_job", args: "{\"job_id\":\"J-42\"}", result: "pending"})
        expect(firstStop(loopOf(12, poll), labelled, {...loopStops, exact_loop: {ignore_tools: ["check_job"]}})).toBeNull()
    })

    it("a long run on a labelled id stops at the 200-call default cap", ()=>{
        const bodies = Array.from({length: 205}, (_, index)=>({model: "llama3.1:8b", messages: [{role: "user", content: `Step ${index}`}]}))
        expect(firstStop(bodies, labelled, {})).toBe(201)
    })

    it("an exact tool loop with no run label is linked by its conversation and stops at call 4", ()=>{
        expect(firstStop(loopOf(30, sameStep), ()=>({}))).toBe(4)
    })

    it("an exact tool loop whose tracer starts a new trace on every call, with no run label, stops at call 4", ()=>{
        expect(firstStop(loopOf(30, sameStep), (index)=>({traceparent: traceparent(index + 1)}))).toBe(4)
    })

    it("a batch job sharing one run id is not blocked by duplicate inputs spread through the batch", ()=>{
        const inputs = ["Summarise invoice A.", "Summarise invoice B.", "Summarise invoice A.", "Summarise invoice C.", "Summarise invoice A.", "Summarise invoice D."]
        const bodies = inputs.map((content)=>({model: "llama3.1:8b", messages: [{role: "user", content}]}))
        expect(firstStop(bodies, labelled)).toBeNull()
    })

    it("a batch job still stops when the same input is sent three times in a row", ()=>{
        const inputs = ["Summarise invoice A.", "Summarise invoice B.", "Summarise invoice B.", "Summarise invoice B."]
        const bodies = inputs.map((content)=>({model: "llama3.1:8b", messages: [{role: "user", content}]}))
        expect(firstStop(bodies, labelled)).toBe(4)
    })

    it("two users who open with the same message are not merged into one run", ()=>{
        const opener = (reply: string)=>[{role: "system", content: "You are an order assistant."}, {role: "user", content: "Is order 42 shipped?"}, {role: "assistant", content: reply}, {role: "user", content: "Thanks"}]
        const core = createCore({policy: parsePolicy(loopStops)})
        const keys = ["It shipped today.", "It is still processing."].map((reply, index)=>{
            const pre = openaiChat.toPreCall({body: Buffer.from(JSON.stringify({model: "m", messages: opener(reply)})), headers: {traceparent: traceparent(index + 1)}, ts: 1000 + index, stepId: `s${index}`, config: defaultPolicy().identity})
            return (core.check(pre).event ?? pre).runKey
        })
        expect(keys[0]).not.toBe(keys[1])
    })
})

describe("known gaps, Phase 2", ()=>{
    it.fails("an identical request with a new trace on every call and no run label stops", ()=>{
        expect(firstStop(sameRequest(30), (index)=>({traceparent: traceparent(index + 1)}))).not.toBeNull()
    })

    it.fails("a tool loop whose result carries a timestamp stops within 5 calls", ()=>{
        const stamped = (index: number)=>({name: "check_order", args: "{\"order_id\":\"42\"}", result: `{"status":"processing","checked_at":"2026-12-21T10:00:0${index}Z"}`})
        const at = firstStop(loopOf(30, stamped), labelled)
        expect(at !== null && at <= 5).toBe(true)
    })

    it.fails("a tool loop whose argument is a counter stops within 5 calls", ()=>{
        const counter = (index: number)=>({name: "check_order", args: `{"order_id":"42","attempt":${index}}`, result: "{\"status\":\"processing\"}"})
        const at = firstStop(loopOf(30, counter), labelled)
        expect(at !== null && at <= 5).toBe(true)
    })

    it.fails("a verifier bounce whose draft changes slightly each round stops within 8 rounds", ()=>{
        const bodies = Array.from({length: 40}, (_, round)=>({model: "llama3.1:8b", messages: [
            {role: "system", content: "You write a refund reply. A reviewer checks it."},
            {role: "user", content: `Draft ${round}: We are sorry for the delay${".".repeat(round % 3 + 1)} Your refund is on its way.`},
            {role: "assistant", content: "Reviewer: not quite right, try again."}
        ]}))
        const at = firstStop(bodies, labelled)
        expect(at !== null && at <= 8).toBe(true)
    })

    it.fails("the OpenAI Responses API is judged", ()=>{
        expect(dialectFor("POST", "/v1/responses", dialects)).not.toBeNull()
    })

})
