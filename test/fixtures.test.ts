import {describe, it, expect, afterAll} from "vitest"
import fs from "node:fs"
import path from "node:path"
import {request} from "undici"
import type {AddressInfo} from "node:net"
import {buildProxy} from "../src/proxy/server.ts"
import {createCore} from "../src/core/core.ts"
import {defaultPolicy, parsePolicy} from "../src/core/policy.ts"
import {dialects} from "../src/proxy/dialects/index.ts"
import type {Verdict} from "../src/core/events.ts"
import {describeFixture, dialectFixtureDirs, readFixture, type Expectation} from "./helpers/expect.ts"
import {fixturesRoot} from "./helpers/fixtures.ts"
import {fromFixture, startUpstream} from "./helpers/upstream.ts"

const fakeKey = "sk-" + "Qx7".repeat(8)
const closers: (()=>Promise<void>)[] = []

afterAll(async ()=>{
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

const sendable = (headers: Record<string, unknown>)=>{
    const out: Record<string, string> = {}
    for(const [key, value] of Object.entries(headers)){
        if(typeof value !== "string" || ["host", "content-length", "connection", "transfer-encoding"].includes(key)){
            continue
        }
        out[key] = value === "REDACTED" ? fakeKey : value
    }
    return out
}

const sampleVerdict: Verdict = {
    detector: "exact_loop",
    level: "triggered",
    signal: "request_repeat",
    scope: "run",
    key: "hdr:fixture-run",
    runKey: "hdr:fixture-run",
    sessionKey: null,
    agent: "fixture-agent",
    stepId: "step-1",
    firstBadStep: "step-1",
    ts: 1_800_000_000_000,
    degraded: false,
    missing: [],
    summary: "the same request was sent 3 times",
    evidence: {repeats: 3}
}

const dirs = dialectFixtureDirs()

describe("every recorded fixture", ()=>{
    it("has an expect.json for each recording", ()=>{
        const missing = dirs.filter((dir)=>!fs.existsSync(path.join(dir, "expect.json")))
        expect(missing.map((dir)=>path.relative(fixturesRoot, dir))).toEqual([])
        expect(dirs.length).toBeGreaterThan(0)
    })

    for(const dir of dirs){
        const label = path.relative(fixturesRoot, dir)
        const file = path.join(dir, "expect.json")
        if(!fs.existsSync(file)){
            continue
        }
        describe(label, ()=>{
            const item = readFixture(dir)
            const expected = JSON.parse(fs.readFileSync(file, "utf8")) as Expectation

            it("is read the way expect.json says", ()=>{
                expect(describeFixture(item)).toEqual(expected)
            })

            it("passes through the proxy byte for byte, and no key reaches Agent Gate's own output", async ()=>{
                const upstream = await startUpstream(()=>fromFixture(item))
                closers.push(upstream.close)
                const records: Record<string, unknown>[] = []
                const logs: string[] = []
                const policy = parsePolicy({shadow: true})
                const {app} = buildProxy({
                    upstream: upstream.url,
                    core: createCore({policy}),
                    identity: policy.identity,
                    record: (entry)=>records.push(entry),
                    log: (name, data)=>logs.push(`${name} ${JSON.stringify(data)}`),
                    notify: (alert)=>logs.push(JSON.stringify(alert))
                })
                await app.listen({port: 0, host: "127.0.0.1"})
                closers.push(()=>app.close())
                const port = (app.server.address() as AddressInfo).port
                const res = await request(`http://127.0.0.1:${port}${item.meta.path}`, {method: item.meta.method as "POST", headers: sendable(item.meta.headers), body: item.request})
                const bytes = Buffer.from(await res.body.arrayBuffer())
                expect(res.statusCode).toBe(item.meta.status)
                expect(bytes.equals(item.response)).toBe(true)
                expect(upstream.received[0]?.body.equals(item.request)).toBe(true)
                const output = JSON.stringify(records) + logs.join("\n")
                expect(output).not.toContain(fakeKey)
                expect(records.filter((entry)=>entry.kind === "pre_call").length).toBe(expected.judged ? 1 : 0)
            })
        })
    }
})

describe("every adapter's refusal", ()=>{
    for(const dialect of dialects){
        it(`${dialect.name} refuses in its own error format with a no-retry signal`, ()=>{
            const refusal = dialect.refusal(sampleVerdict)
            expect(refusal.status).toBeGreaterThanOrEqual(400)
            expect(refusal.status).toBeLessThan(500)
            expect([408, 409, 429]).not.toContain(refusal.status)
            expect(refusal.headers["x-should-retry"]).toBe("false")
            const body = JSON.parse(refusal.body.toString("utf8"))
            expect(JSON.stringify(body)).toContain("hdr:fixture-run")
            const failed = dialect.errorResponse(502, "upstream down", "upstream_error")
            expect(failed.status).toBe(502)
            expect(()=>JSON.parse(failed.body.toString("utf8"))).not.toThrow()
        })
    }
})
