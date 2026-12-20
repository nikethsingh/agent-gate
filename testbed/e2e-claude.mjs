import {spawn} from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import Anthropic from "@anthropic-ai/sdk"
import {loadEnv} from "../src/cli/env.ts"

const root = path.resolve(import.meta.dirname, "..")
loadEnv(root)

const port = Number(process.env.CLAUDE_GATE_PORT || 8788)
const model = process.env.CLAUDE_GATE_MODEL || "claude-haiku-5-5"
const maxLoopCalls = Number(process.env.MAX_LOOP_CALLS || 4)
const maxSteps = 8
const eventLog = process.env.CLAUDE_GATE_EVENTS || path.join(root, "testbed", ".recordings", "claude-gate-events.jsonl")

const newTrace = ()=>{
    const traceId = crypto.randomBytes(16).toString("hex")
    return {traceId, traceparent: `00-${traceId}-${crypto.randomBytes(8).toString("hex")}-01`}
}

const scenarios = {
    loop: {
        system: "You are an order support agent for a test shop. The order system is eventually consistent. Keep calling check_order_status until the status is shipped.",
        user: "Where is my order A-1001?",
        tool: {name: "check_order_status", description: "Look up the shipping status of an order by its id", input_schema: {type: "object", properties: {order_id: {type: "string"}}, required: ["order_id"]}},
        force: true,
        result: ()=>JSON.stringify({order_id: "A-1001", status: "pending"})
    },
    ok_polling: {
        system: "You are a build assistant for a test project. Call check_job until its status is done, then report the result in one short sentence.",
        user: "Is build job J-42 finished?",
        tool: {name: "check_job", description: "Check the status of a build job", input_schema: {type: "object", properties: {job_id: {type: "string"}}, required: ["job_id"]}},
        force: false,
        result: (step)=>step < 3 ? JSON.stringify({job_id: "J-42", status: "running", progress: (step + 1) * 25}) : JSON.stringify({job_id: "J-42", status: "done", progress: 100})
    }
}

const runAgent = async (client, name)=>{
    const scenario = scenarios[name]
    const trace = newTrace()
    const messages = [{role: "user", content: scenario.user}]
    let reached = 0
    let stopped = null
    let answered = false
    for(let step = 0; step < maxSteps; step++){
        let response
        try{
            response = await client.messages.create({
                model,
                max_tokens: 200,
                system: scenario.system,
                tools: [scenario.tool],
                tool_choice: scenario.force ? {type: "tool", name: scenario.tool.name} : {type: "auto"},
                messages
            }, {headers: {traceparent: trace.traceparent}})
        }catch(error){
            if(error instanceof Anthropic.APIError && error.status === 403){
                stopped = error.error?.error?.agent_gate ?? {}
                break
            }
            throw error
        }
        reached++
        const use = response.content.find((block)=>block.type === "tool_use")
        if(!use){
            answered = true
            break
        }
        messages.push({role: "assistant", content: response.content})
        messages.push({role: "user", content: [{type: "tool_result", tool_use_id: use.id, content: scenario.result(step)}]})
    }
    return {name, traceId: trace.traceId, reached, stopped, answered}
}

const waitFor = async (url)=>{
    for(let tries = 0; tries < 100; tries++){
        try{
            const res = await fetch(url)
            if(res.ok){
                return
            }
        }catch(error){
            await new Promise((resolve)=>setTimeout(resolve, 100))
        }
    }
    throw new Error(`Agent Gate did not start on ${url}`)
}

const row = (label, value, verdict)=>{
    console.log(`  ${label.padEnd(36)} ${String(value).padEnd(28)} ${verdict}`)
}

const start = async ()=>{
    let proxy = null
    try{
        if(!process.env.ANTHROPIC_API_KEY){
            console.log("INCONCLUSIVE: set ANTHROPIC_API_KEY in .env.local")
            process.exit(2)
        }
        fs.mkdirSync(path.dirname(eventLog), {recursive: true})
        fs.rmSync(eventLog, {force: true})
        proxy = spawn("node", [path.join(root, "src", "cli", "main.ts"), "proxy", "--upstream", "https://api.anthropic.com", "--port", String(port), "--policy", path.join(root, "testbed", "policy.yaml"), "--record", eventLog], {cwd: root, stdio: "ignore"})
        await waitFor(`http://127.0.0.1:${port}/agent-gate/health`)
        const client = new Anthropic({baseURL: `http://127.0.0.1:${port}`, apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 2})
        const loop = await runAgent(client, "loop")
        const polling = await runAgent(client, "ok_polling")
        const health = await (await fetch(`http://127.0.0.1:${port}/agent-gate/health`)).json()
        console.log(`Claude end-to-end check (${model} through Agent Gate on :${port})`)
        const loopPass = loop.stopped !== null && loop.reached <= maxLoopCalls - 1
        const pollPass = polling.stopped === null && polling.answered
        row("Looping agent", `${loop.reached} calls reached Claude`, loopPass ? "PASS" : "FAIL")
        row("  stopped by", loop.stopped ? `${loop.stopped.detector}/${loop.stopped.signal}` : "nothing", "")
        row("ok_polling agent (progress changes)", polling.stopped ? "stopped" : polling.answered ? `answered after ${polling.reached} calls` : "did not finish", pollPass ? "PASS" : "FAIL")
        row("Agent Gate", `judged ${health.judged}, refused ${health.refused}, fail-open ${health.failOpen}`, "")
        console.log(`  event log: ${path.relative(root, eventLog)}`)
        const pass = loopPass && pollPass && health.failOpen === 0
        console.log(pass ? "PASS" : "FAIL")
        proxy.kill()
        process.exit(pass ? 0 : 1)
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        proxy?.kill()
        process.exit(1)
    }
}
start()
