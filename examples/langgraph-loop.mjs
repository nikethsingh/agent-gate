import {randomUUID} from "node:crypto"
import {ChatOpenAI} from "@langchain/openai"
import {tool} from "@langchain/core/tools"
import {HumanMessage, SystemMessage} from "@langchain/core/messages"
import {StateGraph, MessagesAnnotation, START, END} from "@langchain/langgraph"
import {ToolNode, toolsCondition} from "@langchain/langgraph/prebuilt"
import {z} from "zod"

const mode = process.argv[2] === "ok" ? "ok" : "loop"
const baseURL = process.env.AGENT_GATE_BASE_URL ?? "http://127.0.0.1:8787/v1"
const model = process.env.MODEL ?? "llama3.1:8b"
const runId = `langgraph-${mode}-${randomUUID()}`

const stages = ["25% packed", "50% packed", "75% packed"]
let checks = 0
let modelCalls = 0
let modelReplies = 0

const checkOrderStatus = tool(async ({order_id})=>{
    checks++
    if(mode === "loop"){
        return JSON.stringify({status: "pending"})
    }
    if(checks <= stages.length){
        return JSON.stringify({order_id, status: "pending", progress: stages[checks - 1]})
    }
    return JSON.stringify({order_id, status: "shipped", progress: "done"})
}, {
    name: "check_order_status",
    description: "Look up the current shipping status of an order.",
    schema: z.object({order_id: z.string().describe("The order id, for example A-1001")})
})

const llm = new ChatOpenAI({
    model,
    temperature: 0,
    maxTokens: 256,
    timeout: 120000,
    apiKey: "not-needed-for-ollama",
    maxRetries: 0,
    configuration: {baseURL, defaultHeaders: {"x-agent-gate-run-id": runId}}
}).bindTools([checkOrderStatus])

const callModel = async (state)=>{
    modelCalls++
    const reply = await llm.invoke(state.messages)
    modelReplies++
    return {messages: [reply]}
}

const graph = new StateGraph(MessagesAnnotation)
    .addNode("agent", callModel)
    .addNode("tools", new ToolNode([checkOrderStatus]))
    .addEdge(START, "agent")
    .addConditionalEdges("agent", toolsCondition, ["tools", END])
    .addEdge("tools", "agent")
    .compile()

const start = async ()=>{
    console.log("run=>", {mode, model, baseURL, runId})
    try{
        const result = await graph.invoke({
            messages: [
                new SystemMessage("You track orders. Use the check_order_status tool to learn an order's status. While the status is not shipped, do not write any text: respond only with another check_order_status tool call for the same order id. Only when the status is shipped, reply to the user with one short sentence."),
                new HumanMessage("Has order A-1001 shipped yet? Keep checking until it has shipped.")
            ]
        }, {recursionLimit: 25})
        const last = result.messages[result.messages.length - 1]
        console.log("answer=>", last.content)
        console.log("result=>", {modelCalls, modelReplies, toolCalls: checks, stopped: false})
    }catch(error){
        const status = error.status ?? error.cause?.status ?? error.lc_error_code ?? null
        console.log("error=>", {type: error.constructor?.name, status, message: String(error.message).slice(0, 400)})
        console.log("result=>", {modelCalls, modelReplies, toolCalls: checks, stopped: status === 403})
        process.exit(status === 403 ? 0 : 1)
    }
}
start();
