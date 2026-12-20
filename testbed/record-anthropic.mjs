import {spawn} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {loadEnv} from "../src/cli/env.ts"

const root = path.resolve(import.meta.dirname, "..")
loadEnv(root)

const port = 11501
const base = `http://127.0.0.1:${port}`
const model = process.env.RECORD_MODEL || "claude-haiku-5-5"
const only = process.argv.slice(2)
const dropResponseHeaders = /^(anthropic-organization-id|anthropic-workspace-id|cf-ray|set-cookie|x-envoy-upstream-service-time|server-timing)$/i

const headers = (extra = {})=>({
    "content-type": "application/json",
    "accept-encoding": "identity",
    "anthropic-version": "2023-06-01",
    "x-api-key": process.env.ANTHROPIC_API_KEY,
    ...extra
})

const tools = [{
    name: "check_order_status",
    description: "Look up the shipping status of an order by its id",
    input_schema: {type: "object", properties: {order_id: {type: "string"}}, required: ["order_id"]}
}]

const system = "You are a support agent for a test shop. Use the tools to answer. Keep replies short."

const call = async (body, extra)=>{
    const res = await fetch(`${base}/v1/messages`, {method: "POST", headers: headers(extra), body: JSON.stringify(body)})
    const text = await res.text()
    return {status: res.status, text}
}

const parseStream = (text)=>{
    const content = []
    for(const line of text.split("\n")){
        if(!line.startsWith("data:")){
            continue
        }
        const data = JSON.parse(line.slice(5).trim())
        if(data.type === "content_block_start"){
            content[data.index] = {...data.content_block}
            if(content[data.index].type === "tool_use"){
                content[data.index].input = ""
            }
        }
        if(data.type === "content_block_delta" && data.delta.type === "text_delta"){
            content[data.index].text += data.delta.text
        }
        if(data.type === "content_block_delta" && data.delta.type === "input_json_delta"){
            content[data.index].input += data.delta.partial_json
        }
    }
    return content.map((block)=>block.type === "tool_use" ? {...block, input: block.input === "" ? {} : JSON.parse(block.input)} : block)
}

const toolLoop = async (stream, turns)=>{
    const messages = [{role: "user", content: "Where is my order A-1001? Keep checking until it has shipped."}]
    for(let turn = 0; turn < turns; turn++){
        const body = {model, max_tokens: 200, system, tools, tool_choice: {type: "tool", name: "check_order_status"}, messages}
        if(stream){
            body.stream = true
        }
        const res = await call(body)
        if(res.status !== 200){
            console.log("tool loop stopped=>", res.status)
            return
        }
        const content = stream ? parseStream(res.text) : JSON.parse(res.text).content
        const use = content.find((block)=>block.type === "tool_use")
        messages.push({role: "assistant", content})
        messages.push({role: "user", content: [{type: "tool_result", tool_use_id: use.id, content: "{\"order_id\":\"A-1001\",\"status\":\"pending\"}"}]})
    }
}

const cases = {
    "plain-chat": async ()=>{
        await call({model, max_tokens: 40, messages: [{role: "user", content: "Say hello in five words."}]})
    },
    "plain-chat-gzip": async ()=>{
        await call({model, max_tokens: 40, messages: [{role: "user", content: "Say hello in five words."}]}, {"accept-encoding": "gzip"})
    },
    "plain-chat-streamed": async ()=>{
        await call({model, max_tokens: 40, stream: true, messages: [{role: "user", content: "Say hello in five words."}]})
    },
    "system-prompt": async ()=>{
        await call({model, max_tokens: 40, system: [{type: "text", text: system}], metadata: {user_id: "test-user-42"}, messages: [{role: "user", content: "Hi, who are you?"}]})
    },
    "tool-loop": async ()=>{
        await toolLoop(false, 4)
    },
    "tool-loop-streamed": async ()=>{
        await toolLoop(true, 4)
    },
    "unknown-model-404": async ()=>{
        await call({model: "claude-no-such-model", max_tokens: 10, messages: [{role: "user", content: "hi"}]})
    },
    "unknown-model-404-streamed": async ()=>{
        await call({model: "claude-no-such-model", max_tokens: 10, stream: true, messages: [{role: "user", content: "hi"}]})
    },
    "trace-headers": async ()=>{
        await call({model, max_tokens: 20, messages: [{role: "user", content: "Reply with OK."}]}, {
            traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            baggage: "session.id=sess-anthropic-1,agent_gate.agent=support-bot"
        })
    }
}

const waitFor = async (url)=>{
    for(let tries = 0; tries < 50; tries++){
        try{
            await fetch(url)
            return
        }catch(error){
            await new Promise((resolve)=>setTimeout(resolve, 100))
        }
    }
    throw new Error("recorder did not start")
}

const scrub = (dir)=>{
    for(const step of fs.readdirSync(dir)){
        const file = path.join(dir, step, "meta.json")
        if(!fs.existsSync(file)){
            continue
        }
        const meta = JSON.parse(fs.readFileSync(file, "utf8"))
        for(const key of Object.keys(meta.responseHeaders ?? {})){
            if(dropResponseHeaders.test(key)){
                delete meta.responseHeaders[key]
            }
        }
        fs.writeFileSync(file, JSON.stringify(meta, null, 4) + "\n")
    }
}

const start = async ()=>{
    try{
        if(!process.env.ANTHROPIC_API_KEY){
            console.log("error=>", "set ANTHROPIC_API_KEY in .env.local")
            process.exit(1)
        }
        for(const [name, run] of Object.entries(cases)){
            if(only.length > 0 && !only.includes(name)){
                continue
            }
            const dir = path.join(root, "fixtures", "anthropic-messages", name)
            fs.rmSync(dir, {recursive: true, force: true})
            const recorder = spawn("node", [path.join(root, "testbed", "recorder.mjs"), String(port), "https://api.anthropic.com"], {env: {...process.env, RECORD_DIR: dir, RECORDINGS: path.join(root, "testbed", ".recordings", "anthropic-recordings.jsonl")}, stdio: "ignore"})
            try{
                await waitFor(base)
                await run()
                await new Promise((resolve)=>setTimeout(resolve, 300))
            }finally{
                recorder.kill()
            }
            scrub(dir)
            console.log("recorded=>", name, fs.readdirSync(dir).length)
        }
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        process.exit(1)
    }
}
start()
