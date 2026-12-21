import {describe, it, expect, afterEach} from "vitest"
import {request} from "undici"
import type {AddressInfo} from "node:net"
import * as anthropic from "../src/proxy/dialects/anthropic-messages.ts"
import {buildProxy, splitAgentPrefix, type InspectEntry} from "../src/proxy/server.ts"
import {createCore} from "../src/core/core.ts"
import {buildLabelRules} from "../src/core/identity.ts"
import {defaultPolicy, parsePolicy, type PolicyInput} from "../src/core/policy.ts"
import {clientProfiles, providers, resolveUpstream, shippedClients, shippedProviders} from "../src/cli/audiences.ts"
import {createInspector} from "../src/cli/inspect.ts"
import {fixture, fixtureCase} from "./helpers/fixtures.ts"
import {fromFixture, startUpstream} from "./helpers/upstream.ts"

const closers: (()=>Promise<void>)[] = []
const probeKey = ["probe", "value", "xyz"].join("-")

afterEach(async ()=>{
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

const proxyWith = async (policyInput: PolicyInput, script: (index: number)=>ReturnType<typeof fromFixture>, extra: {inspect?: (entry: InspectEntry)=>void} = {})=>{
    const upstream = await startUpstream((index)=>script(index))
    closers.push(upstream.close)
    const policy = parsePolicy(policyInput)
    const {app, stats} = buildProxy({upstream: upstream.url, core: createCore({policy}), identity: policy.identity, rules: buildLabelRules(clientProfiles(policy)), log: ()=>{}, inspect: extra.inspect})
    await app.listen({port: 0, host: "127.0.0.1"})
    closers.push(()=>app.close())
    return {proxy: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, upstream, stats}
}

describe("shipped audience data", ()=>{
    it("parses, and every provider names shapes the proxy has", ()=>{
        const known = new Set(["openai-chat", "anthropic-messages"])
        for(const entry of Object.values(shippedProviders())){
            expect(entry.shapes.every((shape)=>known.has(shape))).toBe(true)
        }
        expect(Object.keys(shippedClients())).toContain("claude-code")
    })
})

describe("client profiles", ()=>{
    const config = defaultPolicy().identity
    const rules = buildLabelRules(clientProfiles(defaultPolicy()))
    const recorded = fixture("anthropic-messages", "claude-code-edited")

    it("labels a recorded Claude Code call by its session header, so its loops can be stopped", ()=>{
        const pre = anthropic.toPreCall({body: recorded.request, headers: recorded.meta.headers, ts: 1, stepId: "s1", config, rules})
        expect(pre.runKey).toBe("prof:00000000-0000-4000-8000-00000000c0de")
        expect(pre.runKeySource).toBe("profile")
        expect(pre.sessionKey).toBe("00000000-0000-4000-8000-00000000c0de")
        expect(pre).toMatchObject({agent: "claude-code", agentSource: "profile"})
    })

    it("does not touch a call without the profile's header, and standard labels still come first", ()=>{
        const plain = fixture("anthropic-messages", "plain-chat")
        expect(anthropic.toPreCall({body: plain.request, headers: plain.meta.headers, ts: 1, stepId: "s1", config, rules}).agentSource).toBe("unknown")
        const traced = anthropic.toPreCall({body: recorded.request, headers: {...recorded.meta.headers, "x-agent-gate-run-id": "mine", "x-agent-gate-agent": "named"}, ts: 1, stepId: "s1", config, rules})
        expect(traced).toMatchObject({runKey: "hdr:mine", agent: "named", agentSource: "header"})
    })

    it("lets the policy file add a client, and refuses a profile with no header label", ()=>{
        const policy = parsePolicy({clients: {n8n: {labels: [{gives: "run", from: "header", name: "x-n8n-execution-id"}]}}})
        expect(clientProfiles(policy).map((profile)=>profile.name)).toEqual(expect.arrayContaining(["claude-code", "n8n"]))
        expect(()=>parsePolicy({clients: {bad: {labels: [{gives: "agent", from: "value", value: "x"}]}}})).toThrow()
        expect(()=>parsePolicy({clients: {bad: {labels: [{gives: "run", from: "header", name: "bad header!"}]}}})).toThrow()
    })
})

describe("a name in the address", ()=>{
    it("splits only a valid /k/<name> prefix", ()=>{
        expect(splitAgentPrefix("/k/client-a/v1/chat/completions?x=1")).toEqual({agent: "client-a", url: "/v1/chat/completions?x=1"})
        expect(splitAgentPrefix("/k/client-a")).toEqual({agent: "client-a", url: "/"})
        expect(splitAgentPrefix("/k/client-a?x=1")).toEqual({agent: "client-a", url: "/?x=1"})
        expect(splitAgentPrefix("/k/../v1")).toEqual({agent: null, url: "/k/../v1"})
        expect(splitAgentPrefix("/k/x%2Fv1")).toEqual({agent: null, url: "/k/x%2Fv1"})
        expect(splitAgentPrefix("/k/bad name/v1")).toEqual({agent: null, url: "/k/bad name/v1"})
        expect(splitAgentPrefix("/v1/k/x")).toEqual({agent: null, url: "/v1/k/x"})
    })

    it("stops client-a at its own limit, forwards without the prefix, and leaves client-b alone", async ()=>{
        const calls = fixtureCase("openai-chat", "plain-chat")
        const h = await proxyWith({agents: {"client-a": {caps: {agent: {window_s: 3600, model_calls: 2}}}}}, ()=>fromFixture(calls[0]!))
        const send = async (name: string)=>{
            const res = await request(`${h.proxy}/k/${name}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json"}, body: calls[0]!.request})
            await res.body.text()
            return res.statusCode
        }
        expect([await send("client-a"), await send("client-a"), await send("client-a"), await send("client-b")]).toEqual([200, 200, 403, 200])
        expect(h.upstream.received.map((item)=>item.url)).toEqual(["/v1/chat/completions", "/v1/chat/completions", "/v1/chat/completions"])
        expect(h.upstream.received.every((item)=>item.body.equals(calls[0]!.request))).toBe(true)
    })
})

describe("providers", ()=>{
    it("turns a provider name into its address and keeps typed addresses working", ()=>{
        const known = providers(defaultPolicy())
        expect(resolveUpstream("anthropic", known)).toEqual({url: "https://api.anthropic.com", provider: "anthropic"})
        expect(resolveUpstream("xai", known).url).toBe("https://api.x.ai")
        expect(resolveUpstream("http://127.0.0.1:9999", known)).toEqual({url: "http://127.0.0.1:9999", provider: null})
        expect(()=>resolveUpstream("nope", known)).toThrow(/unknown provider "nope"/)
    })

    it("lets the policy file add a provider", ()=>{
        const known = providers(parsePolicy({providers: {groq: {url: "https://api.groq.com/openai", shapes: ["openai-chat"]}}}))
        expect(resolveUpstream("groq", known).url).toBe("https://api.groq.com/openai")
    })
})

describe("inspect", ()=>{
    it("reports shapes, labels and header names, never header values, and drafts a profile", async ()=>{
        const inspector = createInspector()
        const item = fixture("anthropic-messages", "plain-chat")
        const h = await proxyWith({}, ()=>fromFixture(item), {inspect: (entry)=>inspector.add(entry)})
        for(const id of ["exec-1", "exec-2"]){
            const res = await request(`${h.proxy}/v1/messages`, {method: "POST", headers: {"content-type": "application/json", "x-api-key": probeKey, "x-tool-execution-id": id}, body: item.request})
            await res.body.text()
        }
        const text = inspector.summary("tool")
        expect(text).toContain("anthropic-messages 2")
        expect(text).toContain("x-tool-execution-id")
        expect(text).toContain("{gives: run, from: header, name: x-tool-execution-id}")
        expect(text).toContain("token usage read on 2 of 2")
        expect(text).not.toContain(probeKey)
        expect(text).not.toContain("exec-1")
        expect(text).not.toContain("name: x-api-key")
    })
})

describe("audience index", ()=>{
    it("is in step with the README table, and every guide it names exists", async ()=>{
        const fs = await import("node:fs")
        const path = await import("node:path")
        const {audiences, audienceTable, withAudienceTable} = await import("../src/cli/audiences.ts")
        const root = path.resolve(import.meta.dirname, "..")
        const readme = fs.readFileSync(path.join(root, "README.md"), "utf8")
        expect(withAudienceTable(readme, audienceTable(audiences()))).toBe(readme)
        for(const item of audiences()){
            if(item.guide){
                expect(fs.existsSync(path.join(root, item.guide))).toBe(true)
            }
        }
    })
})

describe("review fixes, second pass", ()=>{
    it("gives inspect hashes of safe headers only, never of keys or tokens", async ()=>{
        const {safeHeaderHashes} = await import("../src/proxy/server.ts")
        const hashes = safeHeaderHashes({"x-api-key": "k", authorization: "Bearer k", "x-agent-gate-token": "t", cookie: "c", "x-tool-execution-id": "e1"})
        expect(Object.keys(hashes)).toEqual(["x-tool-execution-id"])
    })

    it("applies a profile's default limits to its agent, and a policy entry for that agent changes only the keys it names", async ()=>{
        const {withClientDefaults} = await import("../src/cli/audiences.ts")
        const {agentPolicy} = await import("../src/core/policy.ts")
        const shipped = agentPolicy(withClientDefaults(defaultPolicy()), "claude-code")
        expect(shipped.runCaps.wall_clock_s).toBe(86400)
        const own = agentPolicy(withClientDefaults(parsePolicy({agents: {"claude-code": {caps: {run: {wall_clock_s: 600}}}}})), "claude-code")
        expect(own.runCaps.wall_clock_s).toBe(600)
    })

    it("puts profile run labels after the explicit labels and before the trace and the user field", ()=>{
        const rules = buildLabelRules(clientProfiles(defaultPolicy()))
        expect(rules.run.map((rule)=>rule.source)).toEqual(["header", "baggage", "profile", "traceparent", "user"])
    })
})
