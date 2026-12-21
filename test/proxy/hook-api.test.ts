import {describe, it, expect} from "vitest"
import {buildProxy} from "../../src/proxy/server.ts"
import {createCore} from "../../src/core/core.ts"
import {parsePolicy} from "../../src/core/policy.ts"

const build = (token?: string)=>{
    const policy = parsePolicy({actions: {exact_loop: {triggered: "stop"}}})
    const core = createCore({policy})
    const records: Record<string, unknown>[] = []
    const {app} = buildProxy({upstream: "http://127.0.0.1:1", core, identity: policy.identity, log: ()=>{}, record: (entry)=>records.push(entry), token})
    return {app, core, records}
}

const check = (app: ReturnType<typeof build>["app"], headers: Record<string, string> = {})=>app.inject({method: "POST", url: "/agent-gate/v1/check", headers: {"content-type": "application/json", ...headers}, payload: JSON.stringify({request: {model: "m", messages: [{role: "user", content: "same"}]}, headers: {"x-agent-gate-run-id": "hook-1", authorization: "Bearer nope"}})})

describe("decision API for gateway hooks", ()=>{
    it("allows, counts the reported usage, and stops the third identical request", async ()=>{
        const {app, core, records} = build()
        const first = JSON.parse((await check(app)).body)
        expect(first).toMatchObject({action: "allow", run_key: "hdr:hook-1"})
        const report = await app.inject({method: "POST", url: "/agent-gate/v1/report", headers: {"content-type": "application/json"}, payload: JSON.stringify({step_id: first.step_id, ok: true, usage: {input_tokens: 40, output_tokens: 2}})})
        expect(JSON.parse(report.body)).toEqual({reported: true})
        expect(core.runSnapshot("hdr:hook-1", Date.now())?.inputTokens).toBe(40)
        const second = JSON.parse((await check(app)).body)
        await app.inject({method: "POST", url: "/agent-gate/v1/report", headers: {"content-type": "application/json"}, payload: JSON.stringify({step_id: second.step_id, ok: true, usage: {input_tokens: 40, output_tokens: 2}})})
        const third = JSON.parse((await check(app)).body)
        expect(third.action).toBe("stop")
        expect(third.agent_gate.detector).toBe("exact_loop")
        expect(JSON.stringify(records)).not.toContain("Bearer nope")
    })

    it("refuses a report for a step it never allowed, and asks for the caller token when set", async ()=>{
        const {app} = build("caller-token-1234")
        expect((await check(app)).statusCode).toBe(401)
        expect((await check(app, {"x-agent-gate-token": "caller-token-1234"})).statusCode).toBe(200)
        const report = await app.inject({method: "POST", url: "/agent-gate/v1/report", headers: {"content-type": "application/json", "x-agent-gate-token": "caller-token-1234"}, payload: JSON.stringify({step_id: "nope", ok: true})})
        expect(report.statusCode).toBe(404)
    })
})
