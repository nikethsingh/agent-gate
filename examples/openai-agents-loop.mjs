import {randomUUID} from "node:crypto"
import OpenAI from "openai"
import {Agent, run, tool, setDefaultOpenAIClient, setOpenAIAPI, setTracingDisabled} from "@openai/agents"
import {z} from "zod"

const mode = process.argv[2] === "ok" ? "ok" : "loop"
const baseURL = process.env.AGENT_GATE_BASE_URL ?? "http://127.0.0.1:8787/v1"
const model = process.env.MODEL ?? "llama3.1:8b"
const runId = `agents-${mode}-${randomUUID()}`

const stages = ["25% packed", "50% packed", "75% packed"]
let checks = 0
let modelCalls = 0
let modelReplies = 0

const countingFetch = async (url, init)=>{
    modelCalls++
    const response = await fetch(url, init)
    if(response.ok){
        modelReplies++
    }
    return response
}

setTracingDisabled(true)
setOpenAIAPI("chat_completions")
setDefaultOpenAIClient(new OpenAI({
    baseURL,
    apiKey: "not-needed-for-ollama",
    maxRetries: 0,
    timeout: 120000,
    fetch: countingFetch,
    defaultHeaders: {"x-agent-gate-run-id": runId}
}))

const checkOrderStatus = tool({
    name: "check_order_status",
    description: "Look up the current shipping status of an order.",
    parameters: z.object({order_id: z.string().describe("The order id, for example A-1001")}),
    execute: async ({order_id})=>{
        checks++
        if(mode === "loop"){
            return JSON.stringify({status: "pending"})
        }
        if(checks <= stages.length){
            return JSON.stringify({order_id, status: "pending", progress: stages[checks - 1]})
        }
        return JSON.stringify({order_id, status: "shipped", progress: "done"})
    }
})

const agent = new Agent({
    name: "Order tracker",
    model,
    modelSettings: {temperature: 0, maxTokens: 256},
    instructions: "You track orders. Use the check_order_status tool to learn an order's status. While the status is not shipped, do not write any text: respond only with another check_order_status tool call for the same order id. Only when the status is shipped, reply to the user with one short sentence.",
    tools: [checkOrderStatus]
})

const start = async ()=>{
    console.log("run=>", {mode, model, baseURL, runId})
    try{
        const result = await run(agent, "Has order A-1001 shipped yet? Keep checking until it has shipped.", {maxTurns: 25})
        console.log("answer=>", result.finalOutput)
        console.log("result=>", {modelCalls, modelReplies, toolCalls: checks, stopped: false})
    }catch(error){
        const status = error.status ?? error.cause?.status ?? null
        console.log("error=>", {type: error.constructor?.name, status, message: String(error.message).slice(0, 400)})
        console.log("result=>", {modelCalls, modelReplies, toolCalls: checks, stopped: status === 403})
        process.exit(status === 403 ? 0 : 1)
    }
}
start();
