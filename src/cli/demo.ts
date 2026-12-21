import http from "node:http"
import type {AddressInfo} from "node:net"
import {request} from "undici"
import {buildProxy} from "../proxy/server.ts"
import {createCore} from "../core/core.ts"
import {parsePolicy} from "../core/policy.ts"
import {createGateMetrics} from "../proxy/metrics.ts"
import {createOtlpExporter} from "../telemetry/otlp.ts"

export type DemoOptions = {
    port: string
    host: string
    once?: boolean
    otlpEndpoint?: string
    print?: (line: string)=>void
}

type Message = Record<string, unknown>

const toolReply = (step: number, promptTokens: number)=>JSON.stringify({
    id: `chatcmpl-demo-${step}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "demo-model",
    choices: [{index: 0, message: {role: "assistant", content: "", tool_calls: [{id: `call_demo_${step}`, index: 0, type: "function", function: {name: "check_order", arguments: "{\"order_id\":\"A-1001\"}"}}]}, finish_reason: "tool_calls"}],
    usage: {prompt_tokens: promptTokens, prompt_tokens_details: {cached_tokens: 0}, completion_tokens: 21, total_tokens: promptTokens + 21}
})

const answerReply = (promptTokens: number)=>JSON.stringify({
    id: "chatcmpl-demo-answer",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "demo-model",
    choices: [{index: 0, message: {role: "assistant", content: "Order A-1001 has shipped."}, finish_reason: "stop"}],
    usage: {prompt_tokens: promptTokens, prompt_tokens_details: {cached_tokens: 0}, completion_tokens: 9, total_tokens: promptTokens + 9}
})

export const startFakeModel = async ()=>{
    const server = http.createServer((req, res)=>{
        const chunks: Buffer[] = []
        req.on("data", (chunk: Buffer)=>chunks.push(chunk))
        req.on("end", ()=>{
            let messages: Message[] = []
            try{
                messages = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as {messages?: Message[]}).messages ?? []
            }catch(error){
                messages = []
            }
            const steps = messages.filter((message)=>message.role === "tool")
            const last = steps[steps.length - 1]
            const promptTokens = 180 + steps.length * 40
            const body = last && String(last.content).includes("shipped") ? answerReply(promptTokens) : toolReply(steps.length, promptTokens)
            setTimeout(()=>{
                res.writeHead(200, {"content-type": "application/json"})
                res.end(body)
            }, 150)
        })
    })
    await new Promise<void>((resolve)=>server.listen(0, "127.0.0.1", ()=>resolve()))
    return {url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: ()=>new Promise<void>((resolve)=>server.close(()=>resolve()))}
}

const runAgent = async (proxy: string, run: string, agent: string, toolResult: (step: number)=>string, print: (line: string)=>void, maxCalls = 12)=>{
    const messages: Message[] = [{role: "system", content: "You are an order assistant. Use check_order until the order has shipped."}, {role: "user", content: "Has order A-1001 shipped yet?"}]
    for(let call = 1; call <= maxCalls; call++){
        const res = await request(`${proxy}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", authorization: "Bearer demo", "x-agent-gate-run-id": run, "x-agent-gate-agent": agent}, body: JSON.stringify({model: "demo-model", messages})})
        const data = await res.body.json() as {choices?: {message: Message}[], error?: {message: string}}
        if(res.statusCode !== 200){
            print(`  call ${call}: refused by Agent Gate (HTTP ${res.statusCode})`)
            print(`    ${data.error?.message ?? "no message"}`)
            return {calls: call, stopped: true}
        }
        const message = data.choices?.[0]?.message ?? {}
        const toolCalls = (message.tool_calls ?? []) as {id: string, function: {name: string, arguments: string}}[]
        if(toolCalls.length === 0){
            print(`  call ${call}: answered "${String(message.content)}"`)
            return {calls: call, stopped: false}
        }
        const result = toolResult(call)
        print(`  call ${call}: model asks for ${toolCalls[0]?.function.name}(${toolCalls[0]?.function.arguments}), tool says ${result}`)
        messages.push(message)
        messages.push({role: "tool", tool_call_id: toolCalls[0]?.id, content: result})
    }
    return {calls: maxCalls, stopped: false}
}

export const runDemo = async (options: DemoOptions)=>{
    const print = options.print ?? ((line: string)=>console.log(line))
    const model = await startFakeModel()
    const policy = parsePolicy({actions: {exact_loop: {triggered: "stop"}}})
    const core = createCore({policy})
    const metrics = createGateMetrics("demo")
    const otlp = options.otlpEndpoint ? createOtlpExporter({endpoint: options.otlpEndpoint, log: ()=>{}}) : undefined
    const adminToken = process.env.AGENT_GATE_ADMIN_TOKEN || undefined
    const {app} = buildProxy({upstream: model.url, core, identity: policy.identity, provider: "demo", metrics, otlp, adminToken, log: ()=>{}})
    await app.listen({port: Number(options.port), host: options.host})
    const proxy = `http://${options.host}:${(app.server.address() as AddressInfo).port}`
    const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "")
    print(`Agent Gate demo: a proxy at ${proxy} in front of a fake model that keeps asking for the same tool. No keys, no network.`)
    print("")
    print("1. A stuck agent: the tool keeps answering \"processing\", so every step is the same")
    const stuck = await runAgent(proxy, `demo-stuck-${stamp}`, "demo-order-bot", ()=>"{\"status\":\"processing\"}", print)
    print(stuck.stopped ? `  Stopped after ${stuck.calls - 1} calls reached the model.` : "  Not stopped (unexpected).")
    print("")
    print("2. A healthy agent: the tool reports progress and the order ships on the fourth check")
    const healthy = await runAgent(proxy, `demo-healthy-${stamp}`, "demo-order-bot", (call)=>call >= 4 ? "{\"status\":\"shipped\"}" : `{"status":"processing","step":${call}}`, print)
    print(healthy.stopped ? "  Stopped (unexpected)." : `  Finished after ${healthy.calls} calls, never stopped.`)
    print("")
    print(`Metrics: ${proxy}/agent-gate/metrics`)
    print(`Limits page: ${proxy}/agent-gate/ui${adminToken ? "" : " (start the demo with AGENT_GATE_ADMIN_TOKEN set to use it)"}`)
    print("Dashboard: run scripts/install-stack.sh --target host.docker.internal:" + (app.server.address() as AddressInfo).port + " and open http://127.0.0.1:3000/d/agent-gate/agent-gate")
    const close = async ()=>{
        await app.close()
        await otlp?.close()
        await model.close()
    }
    if(options.once){
        await close()
        return {stuck, healthy}
    }
    print("")
    print("The demo proxy keeps running so the dashboard can read it. Press Ctrl+C to stop.")
    await new Promise<void>((resolve)=>{
        process.once("SIGINT", ()=>resolve())
        process.once("SIGTERM", ()=>resolve())
    })
    await close()
    return {stuck, healthy}
}
