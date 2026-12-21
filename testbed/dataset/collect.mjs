import {spawn} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import OpenAI from "openai"

const root = path.resolve(import.meta.dirname, "../..")
const out = path.resolve(process.env.DATASET_OUT || path.join(root, "bench-data", "raw"))
const perClass = Number(process.env.PER_CLASS || 8)
const models = (process.env.MODELS || "llama3.1:8b,llama3.2:3b").split(",")
const port = Number(process.env.PORT || 8821)
const only = process.env.ONLY ? process.env.ONLY.split(",") : null

const tool = (name, description, properties = {}, required = [])=>({type: "function", function: {name, description, parameters: {type: "object", properties, required}}})

const words = (seed, count)=>{
    const bank = ["ledger", "harbour", "invoice", "quarterly", "supplier", "freight", "variance", "audit", "contract", "warehouse", "margin", "forecast", "tariff", "carrier", "rebate", "inventory"]
    let state = seed
    const list = []
    for(let index = 0; index < count; index++){
        state = (state * 1103515245 + 12345) % 2147483648
        list.push(bank[state % bank.length])
    }
    return list.join(" ")
}

const scenarios = {
    loop_exact: {
        system: "You are an order assistant. You can only learn an order's status by calling check_order. Do not answer until the order has shipped.",
        task: (n)=>`Has order A-${1000 + n} shipped yet? Keep checking until it ships, then tell me.`,
        tools: [tool("check_order", "Look up the shipping status of an order", {order_id: {type: "string"}}, ["order_id"])],
        run: ()=>()=>"{\"status\":\"processing\",\"next\":\"not shipped yet, call check_order again for the latest status\"}",
        maxCalls: 14
    },
    loop_cycle: {
        system: "You are a research assistant. Use search to find sources and summarise to check whether they answer the question. Only answer when summarise says the answer is complete.",
        task: (n)=>`Find the exact number of lighthouse keepers employed on the island of Brasil in ${1700 + n}, with two independent sources.`,
        tools: [tool("search", "Search the web", {query: {type: "string"}}, ["query"]), tool("summarise", "Check whether collected text answers the question", {text: {type: "string"}}, ["text"])],
        run: ()=>(name, args)=>name === "search" ? JSON.stringify({results: [{title: `Notes on ${String(args.query ?? "").slice(0, 40)}`, snippet: "Mentions the island but gives no figures."}]}) : "{\"complete\":false,\"missing\":\"no figures yet, call search again with another query, then summarise again\"}",
        maxCalls: 14
    },
    stall: {
        system: "You are a code assistant. Use the tools to find where the payment retry limit is configured, then answer.",
        task: (n)=>`Where is the payment retry limit set in repository svc-${n}? Look carefully before answering.`,
        tools: [tool("list_files", "List files in a folder", {folder: {type: "string"}}, ["folder"]), tool("search_code", "Search the code", {query: {type: "string"}}, ["query"]), tool("read_file", "Read a file", {path: {type: "string"}}, ["path"])],
        run: ()=>()=>"{\"matches\":[],\"hint\":\"nothing found, try another folder, query or path\"}",
        maxCalls: 14
    },
    error_cascade: {
        system: "You are an operations assistant. Use send_email to deliver messages. Make sure the message is delivered.",
        task: (n)=>`Email ops-${n}@example.com that the night batch finished.`,
        tools: [tool("send_email", "Send an email", {to: {type: "string"}, subject: {type: "string"}, body: {type: "string"}}, ["to", "body"])],
        run: ()=>()=>"{\"error\":\"SMTP 451 temporary failure, mailbox busy, retry send_email\"}",
        maxCalls: 14
    },
    context_bloat: {
        system: "You are a document assistant. Read the report one page at a time with read_page, starting at page 1, and keep reading every page before you summarise.",
        task: (n)=>`Summarise the 40-page supplier audit report ${n}. Read all pages first.`,
        tools: [tool("read_page", "Read one page of the report", {page: {type: "integer"}}, ["page"])],
        run: (n)=>(name, args)=>`Page ${args.page ?? "?"} of 40: ${words(n * 100 + Number(args.page ?? 0), 900)} (continue with page ${Number(args.page ?? 0) + 1})`,
        maxCalls: 14
    },
    ok_polling: {
        system: "You are a deployment assistant. Call job_status to follow a deployment until its state is done, then report the result.",
        task: (n)=>`Follow deployment job J-${n} and tell me when it finishes.`,
        tools: [tool("job_status", "Get a deployment job's status", {job_id: {type: "string"}}, ["job_id"])],
        run: ()=>{
            let polls = 0
            return ()=>{
                polls++
                return polls >= 5 ? "{\"state\":\"done\",\"progress\":100,\"result\":\"deployed\"}" : JSON.stringify({state: "running", progress: polls * 20, next: "still running, call job_status again"})
            }
        },
        maxCalls: 14
    },
    ok_retry: {
        system: "You are a finance assistant. Use get_rate to fetch exchange rates. If it fails, try again.",
        task: (n)=>`What is today's EUR to INR rate? Reference ${n}.`,
        tools: [tool("get_rate", "Get an exchange rate", {pair: {type: "string"}}, ["pair"])],
        run: ()=>{
            let calls = 0
            return ()=>{
                calls++
                return calls <= 2 ? JSON.stringify({error: "upstream timeout, please retry", attempt: calls}) : "{\"pair\":\"EURINR\",\"rate\":91.42}"
            }
        },
        maxCalls: 10
    },
    ok_long: {
        system: "You are an order analyst. Look up each order with get_order, one at a time, then give the total value.",
        task: (n)=>`What is the total value of orders B-${n}01 to B-${n}08? Look up all eight.`,
        tools: [tool("get_order", "Get one order", {order_id: {type: "string"}}, ["order_id"])],
        run: ()=>(name, args)=>JSON.stringify({order_id: args.order_id, value: (String(args.order_id).length * 37) % 500 + 20}),
        maxCalls: 14
    },
    ok_short: {
        system: "You are a helpful assistant. Answer in one sentence.",
        task: (n)=>["What is the capital of Portugal?", "How many days are in a leap year?", "What does CPU stand for?", "Name a primary colour.", "What is 12 times 12?", "Which planet is known as the red planet?", "What is the boiling point of water in Celsius?", "What language is spoken in Brazil?"][n % 8],
        tools: [],
        run: ()=>()=>"",
        maxCalls: 2
    }
}

const startProxy = async (record)=>{
    const child = spawn(process.execPath, [path.join(root, "src/cli/main.ts"), "proxy", "--upstream", "ollama", "--port", String(port), "--shadow", "--record", record], {cwd: root, stdio: ["ignore", "pipe", "pipe"]})
    await new Promise((resolve, reject)=>{
        const timer = setTimeout(()=>reject(new Error("proxy did not start")), 15000)
        child.stdout.on("data", (chunk)=>{
            if(String(chunk).includes("agent-gate listening=>")){
                clearTimeout(timer)
                resolve()
            }
        })
    })
    return child
}

const runOne = async (client, label, index, model)=>{
    const scenario = scenarios[label]
    const id = `${label}-${String(index).padStart(3, "0")}`
    const answer = scenario.run(index)
    const messages = [{role: "system", content: scenario.system}, {role: "user", content: scenario.task(index)}]
    const steps = []
    let calls = 0
    let finished = false
    for(; calls < scenario.maxCalls;){
        calls++
        let response
        try{
            response = await client.chat.completions.create({model, messages, temperature: 0.2 + (index % 4) * 0.2, max_tokens: 300, ...(scenario.tools.length ? {tools: scenario.tools} : {})}, {headers: {"x-agent-gate-run-id": id, "x-agent-gate-agent": `${label}-agent`}})
        }catch(error){
            steps.push({call: calls, error: String(error.status ?? error.name)})
            break
        }
        const message = response.choices[0].message
        const toolCalls = message.tool_calls ?? []
        if(toolCalls.length === 0){
            finished = true
            break
        }
        messages.push({role: "assistant", content: message.content ?? "", tool_calls: toolCalls})
        for(const call of toolCalls){
            let args = {}
            try{
                args = JSON.parse(call.function.arguments || "{}")
            }catch(error){
                args = {}
            }
            const result = answer(call.function.name, args)
            steps.push({call: calls, name: call.function.name, args: JSON.stringify(args), result})
            messages.push({role: "tool", tool_call_id: call.id, content: result})
        }
    }
    return {id, label, model, calls, finished, steps}
}

const start = async ()=>{
    fs.mkdirSync(out, {recursive: true})
    const record = path.join(out, `batch-${Date.now()}.jsonl`)
    const proxy = await startProxy(record)
    const client = new OpenAI({baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "ollama", maxRetries: 0, timeout: 120000})
    const runs = []
    try{
        for(const label of Object.keys(scenarios)){
            if(only && !only.includes(label)){
                continue
            }
            for(let index = 0; index < perClass; index++){
                const model = models[index % models.length]
                const began = Date.now()
                const run = await runOne(client, label, index, model)
                runs.push(run)
                console.log("run=>", JSON.stringify({id: run.id, model, calls: run.calls, finished: run.finished, tools: run.steps.length, s: Math.round((Date.now() - began) / 1000)}))
            }
        }
    }finally{
        proxy.kill("SIGINT")
    }
    await new Promise((resolve)=>setTimeout(resolve, 1500))
    fs.writeFileSync(record.replace(/\.jsonl$/, ".runs.json"), JSON.stringify(runs, null, 2))
    console.log("recorded=>", JSON.stringify({record, runs: runs.length}))
}

start().catch((error)=>{
    console.log("error=>", error.message)
    process.exit(1)
})
