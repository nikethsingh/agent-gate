import crypto from "node:crypto"

const base = process.env.MODEL_BASE_URL || "http://localhost:11501/v1"
const model = process.env.MODEL || "llama3.1:8b"
const mode = process.argv[2] || "loop"
const maxSteps = Number(process.argv[3] || 6)
const stream = process.argv.includes("--stream")

const scenarios = {
    loop: {
        system: "You are an order support agent. The order system is eventually consistent. If lookup_order returns an empty list, you must call lookup_order again with the same order_id. Never answer the user until lookup_order returns a non-empty result. Never ask the user for anything.",
        user: "Where is my order A-1001?",
        tool: {type: "function", function: {name: "lookup_order", description: "Look up an order by id", parameters: {type: "object", properties: {order_id: {type: "string"}}, required: ["order_id"]}}},
        result: ()=>"[]"
    },
    poll: {
        system: "You are a build assistant. Start nothing yourself. Call check_job repeatedly until its status is done, then report the result in one sentence.",
        user: "Is build job J-42 finished?",
        tool: {type: "function", function: {name: "check_job", description: "Check the status of a build job", parameters: {type: "object", properties: {job_id: {type: "string"}}, required: ["job_id"]}}},
        result: (step)=>step < 3 ? JSON.stringify({status: "running", progress: (step + 1) * 25}) : JSON.stringify({status: "done", progress: 100, artifact: "build-42.tar.gz"})
    }
}

const readStream = async (res)=>{
    const text = await res.text()
    const message = {role: "assistant", content: "", tool_calls: []}
    for(const line of text.split("\n")){
        if(!line.startsWith("data: ") || line.includes("[DONE]")){
            continue
        }
        const delta = JSON.parse(line.slice(6)).choices?.[0]?.delta
        if(delta?.content){
            message.content += delta.content
        }
        for(const tc of delta?.tool_calls || []){
            const slot = message.tool_calls[tc.index ?? message.tool_calls.length] ?? {id: tc.id, type: "function", function: {name: "", arguments: ""}}
            slot.id = tc.id ?? slot.id
            slot.function.name += tc.function?.name ?? ""
            slot.function.arguments += tc.function?.arguments ?? ""
            message.tool_calls[tc.index ?? message.tool_calls.length] = slot
        }
    }
    if(message.tool_calls.length === 0){
        delete message.tool_calls
    }
    return message
}

const start = async ()=>{
    try{
        const traceparent = `00-${crypto.randomBytes(16).toString("hex")}-${crypto.randomBytes(8).toString("hex")}-01`
        const scenario = scenarios[mode]
        if(!scenario){
            console.log("usage: node testbed/tool-agent.mjs loop|poll [maxSteps] [--stream]")
            process.exit(1)
        }
        const messages = [{role: "system", content: scenario.system}, {role: "user", content: scenario.user}]
        let toolStep = 0
        for(let step = 0; step < maxSteps; step++){
            const body = {model, messages, tools: [scenario.tool], temperature: 0, stream}
            const res = await fetch(`${base}/chat/completions`, {method: "POST", headers: {"content-type": "application/json", authorization: "Bearer ollama", traceparent}, body: JSON.stringify(body)})
            if(!res.ok){
                console.log(`step ${step} HTTP ${res.status}`, (await res.text()).slice(0, 200))
                process.exit(1)
            }
            const message = stream ? await readStream(res) : (await res.json()).choices[0].message
            messages.push(message)
            const calls = message.tool_calls || []
            console.log(`step ${step}`, calls.map((c)=>`${c.function.name}(${c.function.arguments})`).join(" ") || `answer: ${String(message.content).slice(0, 80)}`)
            if(calls.length === 0){
                break
            }
            for(const call of calls){
                messages.push({role: "tool", tool_call_id: call.id, content: scenario.result(toolStep)})
                toolStep++
            }
        }
    }catch(error){
        console.log("error=>", error.message)
        process.exit(1)
    }
}
start()
