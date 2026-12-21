import {describe, it, expect, afterEach} from "vitest"
import {request} from "undici"
import type {AddressInfo} from "node:net"
import {buildProxy} from "../../src/proxy/server.ts"
import {createCore} from "../../src/core/core.ts"
import {parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import {createLimits} from "../../src/cli/limits.ts"
import {startUpstream, type Scripted} from "../helpers/upstream.ts"

const closers: (()=>Promise<void>)[] = []
const adminToken = "admin-" + "x".repeat(12)

afterEach(async ()=>{
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

const okReply = (): Scripted=>({status: 200, headers: {"content-type": "application/json"}, chunks: [Buffer.from(JSON.stringify({id: "c", choices: [{index: 0, message: {role: "assistant", content: "OK"}}], usage: {prompt_tokens: 10, completion_tokens: 2}}))]})

const start = async (script: (index: number)=>Scripted, input: PolicyInput = {})=>{
    const upstream = await startUpstream((index)=>script(index))
    closers.push(upstream.close)
    const policy = parsePolicy(input)
    const core = createCore({policy})
    const limits = createLimits(core, policy)
    const records: Record<string, unknown>[] = []
    const {app, stats} = buildProxy({upstream: upstream.url, core, identity: policy.identity, record: (entry)=>records.push(entry), log: ()=>{}, adminToken, limits: limits.control})
    await app.listen({port: 0, host: "127.0.0.1"})
    closers.push(()=>app.close())
    return {proxy: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, upstream, stats, records, limits}
}

const chat = async (proxy: string, content: string, run = "run-1")=>{
    const res = await request(`${proxy}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", "x-agent-gate-run-id": run}, body: JSON.stringify({model: "m", max_tokens: 2000, messages: [{role: "user", content}]})})
    const text = await res.body.text()
    return {status: res.statusCode, text}
}

describe("per-call time limit", ()=>{
    it("cuts off a call that waits too long for the upstream and refuses the run after it", async ()=>{
        const {proxy, upstream, stats, records} = await start((index)=>index === 0 ? {...okReply(), headerDelayMs: 2000} : okReply(), {caps: {call: {max_duration_s: 0.2}}})
        const began = Date.now()
        const first = await chat(proxy, "slow one")
        expect(Date.now() - began).toBeLessThan(1500)
        expect(first.status).toBe(403)
        expect(JSON.parse(first.text).error.agent_gate.signal).toBe("call.duration_s")
        expect(stats.cutOff).toBe(1)
        expect(records.some((entry)=>entry.type === "cut_off")).toBe(true)
        const second = await chat(proxy, "next one")
        expect(second.status).toBe(403)
        expect(upstream.received.length).toBe(1)
    })

    it("closes a streamed reply that has started once the limit passes", async ()=>{
        let release: ()=>void = ()=>{}
        const hold = new Promise<void>((resolve)=>{
            release = resolve
        })
        closers.push(async ()=>release())
        const first = Buffer.from("data: {\"choices\":[{\"delta\":{\"content\":\"Once\"}}]}\n\n")
        const {proxy, stats, upstream} = await start(()=>({status: 200, headers: {"content-type": "text/event-stream"}, chunks: [first, Buffer.from("data: [DONE]\n\n")], hold}), {caps: {call: {max_duration_s: 0.3}}})
        const res = await request(`${proxy}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", "x-agent-gate-run-id": "stream-1"}, body: JSON.stringify({model: "m", stream: true, messages: [{role: "user", content: "tell a story"}]})})
        expect(res.statusCode).toBe(200)
        let received = ""
        let broken = false
        try{
            for await (const chunk of res.body){
                received += Buffer.from(chunk as Buffer).toString("utf8")
            }
        }catch(error){
            broken = true
        }
        expect(received).toContain("Once")
        expect(received).not.toContain("[DONE]")
        expect(broken).toBe(true)
        expect(stats.cutOff).toBe(1)
        await new Promise((resolve)=>setTimeout(resolve, 50))
        expect(upstream.received[0]?.closedEarly).toBe(true)
    })

    it("leaves calls alone when no time limit is set", async ()=>{
        const {proxy} = await start(()=>({...okReply(), headerDelayMs: 300}))
        expect((await chat(proxy, "fine")).status).toBe(200)
    })

    it("only warns in shadow mode and lets the call finish", async ()=>{
        const {proxy, stats} = await start(()=>({...okReply(), headerDelayMs: 500}), {shadow: true, caps: {call: {max_duration_s: 0.1}}})
        expect((await chat(proxy, "slow")).status).toBe(200)
        expect(stats.cutOff).toBe(0)
    })
})

describe("limits endpoint", ()=>{
    it("changes a limit in a running proxy and the next call obeys it", async ()=>{
        const {proxy, records} = await start(()=>okReply())
        expect((await chat(proxy, "x".repeat(4000))).status).toBe(200)
        const refusedWithoutToken = await request(`${proxy}/agent-gate/limits`, {method: "PUT", body: "{}"})
        expect(refusedWithoutToken.statusCode).toBe(401)
        await refusedWithoutToken.body.dump()
        const put = await request(`${proxy}/agent-gate/limits`, {method: "PUT", headers: {"content-type": "application/json", "x-agent-gate-admin-token": adminToken}, body: JSON.stringify({caps: {call: {max_output_tokens: 500}}})})
        expect(put.statusCode).toBe(200)
        expect((await put.body.json() as {caps: {call: {max_output_tokens: number}}}).caps.call.max_output_tokens).toBe(500)
        expect((await chat(proxy, "x".repeat(4000), "run-2")).status).toBe(403)
        expect(records.some((entry)=>entry.type === "audit" && entry.action === "limits")).toBe(true)
        const show = await request(`${proxy}/agent-gate/limits`, {headers: {"x-agent-gate-admin-token": adminToken}})
        const shown = await show.body.json() as {changes: unknown[]}
        expect(shown.changes.length).toBe(1)
    })

    it("rejects an invalid change and keeps the old limits", async ()=>{
        const {proxy} = await start(()=>okReply())
        const put = await request(`${proxy}/agent-gate/limits`, {method: "PUT", headers: {"x-agent-gate-admin-token": adminToken}, body: JSON.stringify({caps: {run: {total_tokens: "lots"}}})})
        expect(put.statusCode).toBe(400)
        await put.body.dump()
        expect((await chat(proxy, "hello")).status).toBe(200)
    })

    it("keeps runtime changes when the policy file is reloaded", async ()=>{
        const {limits} = await start(()=>okReply())
        limits.control.set({caps: {run: {total_tokens: 1234}}})
        const reloaded = limits.reload(parsePolicy({caps: {run: {model_calls: 50}}}))
        expect(reloaded.ok).toBe(true)
        const shown = limits.control.show() as {caps: {run: {total_tokens: number, model_calls: number}}}
        expect(shown.caps.run).toMatchObject({total_tokens: 1234, model_calls: 50})
    })
})
