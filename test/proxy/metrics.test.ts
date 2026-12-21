import {describe, it, expect, afterEach} from "vitest"
import {request} from "undici"
import type {AddressInfo} from "node:net"
import {buildProxy} from "../../src/proxy/server.ts"
import {createCore} from "../../src/core/core.ts"
import {parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import {buildPriceIndex} from "../../src/core/prices.ts"
import {createRegistry} from "../../src/proxy/metrics.ts"
import {startUpstream, type Scripted} from "../helpers/upstream.ts"

const closers: (()=>Promise<void>)[] = []

afterEach(async ()=>{
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

const reply = (): Scripted=>({status: 200, headers: {"content-type": "application/json"}, chunks: [Buffer.from(JSON.stringify({id: "c", choices: [{index: 0, message: {role: "assistant", content: "OK"}}], usage: {prompt_tokens: 1200, completion_tokens: 30, prompt_tokens_details: {cached_tokens: 200}}}))]})

const start = async (input: PolicyInput = {})=>{
    const upstream = await startUpstream(()=>reply())
    closers.push(upstream.close)
    const policy = parsePolicy(input)
    const core = createCore({policy, prices: buildPriceIndex({"gpt-test": {input_cost_per_token: 0.000001, output_cost_per_token: 0.000002}})})
    const {app} = buildProxy({upstream: upstream.url, core, identity: policy.identity, log: ()=>{}, provider: "openai"})
    await app.listen({port: 0, host: "127.0.0.1"})
    closers.push(()=>app.close())
    return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
}

const chat = async (proxy: string, content: string, headers: Record<string, string>)=>{
    const res = await request(`${proxy}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", ...headers}, body: JSON.stringify({model: "gpt-test", messages: [{role: "user", content}]})})
    await res.body.dump()
    return res.statusCode
}

const scrape = async (proxy: string)=>{
    const res = await request(`${proxy}/agent-gate/metrics`)
    expect(res.statusCode).toBe(200)
    expect(String(res.headers["content-type"])).toContain("text/plain")
    return res.body.text()
}

const value = (text: string, line: string)=>{
    const found = text.split("\n").find((item)=>item.startsWith(`${line} `))
    return found === undefined ? null : Number(found.slice(line.length + 1))
}

describe("metrics endpoint", ()=>{
    it("counts calls, tokens, spend, loops and stops in Prometheus text format", async ()=>{
        const proxy = await start({actions: {exact_loop: {triggered: "stop"}}})
        const headers = {"x-agent-gate-run-id": "m-1", "x-agent-gate-agent": "writer"}
        const statuses = [await chat(proxy, "same", headers), await chat(proxy, "same", headers), await chat(proxy, "same", headers)]
        expect(statuses).toEqual([200, 200, 403])
        const text = await scrape(proxy)
        const base = "gen_ai_agent_name=\"writer\",gen_ai_provider_name=\"openai\",gen_ai_request_model=\"gpt-test\""
        expect(value(text, `agent_gate_calls_total{decision="allowed",${base}}`)).toBe(2)
        expect(value(text, `agent_gate_calls_total{decision="warned",${base}}`)).toBeNull()
        expect(value(text, `agent_gate_calls_total{decision="refused",${base}}`)).toBe(1)
        expect(value(text, `gen_ai_client_token_usage_sum{${base},gen_ai_token_type="input"}`)).toBe(2000)
        expect(value(text, `gen_ai_client_token_usage_sum{${base},gen_ai_token_type="cached_input"}`)).toBe(400)
        expect(value(text, `gen_ai_client_token_usage_sum{${base},gen_ai_token_type="output"}`)).toBe(60)
        expect(value(text, `gen_ai_client_operation_duration_seconds_count{${base}}`)).toBe(2)
        expect(value(text, `agent_gate_spend_usd_total{${base}}`)).toBeCloseTo(0.00252, 6)
        expect(value(text, "agent_gate_loops_detected_total{action=\"stop\",detector=\"exact_loop\",gen_ai_agent_name=\"writer\",level=\"triggered\",signal=\"request_fingerprint\"}")).toBe(1)
        expect(value(text, "agent_gate_runs_denied{scope=\"run\"}")).toBe(1)
        expect(value(text, "agent_gate_runs_active{gen_ai_agent_name=\"writer\"}")).toBe(1)
        expect(value(text, "agent_gate_limit_value{gen_ai_agent_name=\"default\",limit=\"model_calls\",scope=\"run\"}")).toBe(200)
        expect(value(text, "agent_gate_limit_usage_ratio{gen_ai_agent_name=\"writer\",limit=\"model_calls\",scope=\"run\"}")).toBeCloseTo(2 / 200, 6)
        const stopAt = value(text, "agent_gate_last_stop_timestamp_seconds{detector=\"exact_loop\"}") as number
        expect(Math.abs(stopAt - Date.now() / 1000)).toBeLessThan(60)
        expect(text).not.toContain("m-1")
    })

    it("shows a changed limit on the next scrape and agent overrides as their own series", async ()=>{
        const proxy = await start({agents: {writer: {caps: {run: {model_calls: 50}}}}})
        const text = await scrape(proxy)
        expect(value(text, "agent_gate_limit_value{gen_ai_agent_name=\"writer\",limit=\"model_calls\",scope=\"run\"}")).toBe(50)
        expect(value(text, "agent_gate_limit_value{gen_ai_agent_name=\"default\",limit=\"total_tokens\",scope=\"run\"}")).toBe(20000000)
    })
})

describe("metric registry", ()=>{
    it("writes histogram buckets cumulatively and escapes label values", ()=>{
        const registry = createRegistry()
        const observe = registry.histogram("test_seconds", "test", [1, 5])
        observe({path: "a\"b\\c"}, 0.5)
        observe({path: "a\"b\\c"}, 3)
        observe({path: "a\"b\\c"}, 9)
        const text = registry.exposition()
        expect(text).toContain("test_seconds_bucket{le=\"1\",path=\"a\\\"b\\\\c\"} 1")
        expect(text).toContain("test_seconds_bucket{le=\"5\",path=\"a\\\"b\\\\c\"} 2")
        expect(text).toContain("test_seconds_bucket{le=\"+Inf\",path=\"a\\\"b\\\\c\"} 3")
        expect(text).toContain("test_seconds_sum{path=\"a\\\"b\\\\c\"} 12.5")
    })

    it("folds label sets past the series limit into other", ()=>{
        const registry = createRegistry()
        const count = registry.counter("test_total", "test")
        for(let index = 0; index < 2500; index++){
            count({agent: `a${index}`})
        }
        const text = registry.exposition()
        expect(text).toContain("test_total{agent=\"other\"} 500")
        expect(text).toContain("agent_gate_metric_series_dropped_total 500")
    })
})

describe("metrics access and formats", ()=>{
    it("asks for the caller token on metrics when the proxy has one", async ()=>{
        const upstream = await startUpstream(()=>reply())
        closers.push(upstream.close)
        const policy = parsePolicy({})
        const token = "caller-" + "t".repeat(12)
        const {app} = buildProxy({upstream: upstream.url, core: createCore({policy}), identity: policy.identity, log: ()=>{}, token})
        await app.listen({port: 0, host: "127.0.0.1"})
        closers.push(()=>app.close())
        const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/agent-gate/metrics`
        const none = await request(url)
        expect(none.statusCode).toBe(401)
        await none.body.dump()
        const bearer = await request(url, {headers: {authorization: `Bearer ${token}`}})
        expect(bearer.statusCode).toBe(200)
        await bearer.body.dump()
        const header = await request(url, {headers: {"x-agent-gate-token": token}})
        expect(header.statusCode).toBe(200)
        await header.body.dump()
    })

    it("serves OpenMetrics with creation times when the scraper asks for it", async ()=>{
        const proxy = await start()
        await chat(proxy, "hello", {"x-agent-gate-run-id": "om-1", "x-agent-gate-agent": "writer"})
        const res = await request(`${proxy}/agent-gate/metrics`, {headers: {accept: "application/openmetrics-text;version=1.0.0,text/plain;q=0.5"}})
        expect(String(res.headers["content-type"])).toContain("application/openmetrics-text")
        const text = await res.body.text()
        expect(text.trimEnd().endsWith("# EOF")).toBe(true)
        expect(text).toContain("# TYPE agent_gate_calls counter")
        expect(text).toMatch(/agent_gate_calls_created\{decision="allowed",[^}]*\} \d+\.?\d*/)
        expect(text).toMatch(/gen_ai_client_token_usage_created\{/)
        expect(text).not.toContain("# TYPE agent_gate_calls_total counter")
    })
})
