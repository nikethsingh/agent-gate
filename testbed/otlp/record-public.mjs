import {spawn} from "node:child_process"
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import {trace, context, SpanKind} from "@opentelemetry/api"
import {TracerProvider, BatchSpanProcessor} from "@opentelemetry/sdk-trace"
import {OTLPTraceExporter} from "@opentelemetry/exporter-trace-otlp-http"

const root = path.resolve(import.meta.dirname, "../..")
const fixtures = path.join(root, "fixtures")
const ollama = "http://127.0.0.1:11434"
const model = process.env.MODEL || "llama3.2:3b"
const loopCalls = 13
const session = "session_public01"
const loopRequest = {
    model,
    temperature: 0,
    messages: [
        {role: "system", content: "You are the drafting step of a reply pipeline for a demo shop. Draft a two-sentence reply to the customer message."},
        {role: "user", content: "My parcel arrived damaged. What should I do?"}
    ]
}
const chatTurns = ["Hi, what can you help me with?", "How do I return an item?", "How long does a refund take?", "Thanks, that is all."]
const chatSystem = "You are a helpful support assistant for a demo shop. Answer in one short sentence."

const traceparent = (span)=>{
    const ctx = span.spanContext()
    return `00-${ctx.traceId}-${ctx.spanId}-01`
}

const post = async (base, url, body, headers)=>{
    const res = await fetch(`${base}${url}`, {method: "POST", headers: {"content-type": "application/json", authorization: "Bearer ollama", ...headers}, body: JSON.stringify(body)})
    const text = await res.text()
    return {status: res.status, text}
}

const runLoop = async (base, tracer, stopOnRefusal)=>{
    const flow = tracer.startSpan("draft-and-verify flow")
    const parent = trace.setSpan(context.active(), flow)
    const results = []
    for(let call = 0; call < loopCalls; call++){
        const span = tracer.startSpan("POST", {kind: SpanKind.CLIENT, attributes: {"http.request.method": "POST", "url.path": "/v1/chat/completions", "server.address": "127.0.0.1"}}, parent)
        const res = await post(base, "/v1/chat/completions", loopRequest, {traceparent: traceparent(span)})
        span.setAttribute("http.response.status_code", res.status)
        span.end()
        results.push(res.status)
        if(stopOnRefusal && res.status === 403){
            break
        }
    }
    flow.end()
    return results
}

const runChat = async (base, tracer)=>{
    const results = []
    for(const message of chatTurns){
        const span = tracer.startSpan(`chat ${model}`, {kind: SpanKind.CLIENT, attributes: {"gen_ai.operation.name": "chat", "gen_ai.request.model": model, "session.id": session}})
        const body = {model, temperature: 0, messages: [{role: "system", content: chatSystem}, {role: "user", content: message}]}
        const res = await post(base, "/v1/chat/completions", body, {traceparent: traceparent(span), baggage: `session.id=${session}`})
        if(res.status === 200){
            const data = JSON.parse(res.text)
            span.setAttribute("gen_ai.response.model", data.model)
            span.setAttribute("gen_ai.usage.input_tokens", data.usage.prompt_tokens)
            span.setAttribute("gen_ai.usage.output_tokens", data.usage.completion_tokens)
        }
        span.end()
        results.push(res.status)
    }
    return results
}

const waitFor = async (url)=>{
    for(let tries = 0; tries < 100; tries++){
        try{
            await fetch(url)
            return
        }catch(error){
            await new Promise((resolve)=>setTimeout(resolve, 100))
        }
    }
    throw new Error(`nothing answered at ${url}`)
}

const children = []

const background = async (args, env, url)=>{
    const child = spawn("node", args, {cwd: root, env: {...process.env, ...env}, stdio: "ignore"})
    children.push(child)
    await waitFor(url)
    return child
}

const stopChild = async (child)=>{
    await new Promise((resolve)=>setTimeout(resolve, 1500))
    child.kill()
    await new Promise((resolve)=>setTimeout(resolve, 300))
}

const fresh = (dir)=>{
    fs.rmSync(dir, {recursive: true, force: true})
    fs.mkdirSync(dir, {recursive: true})
}

const writeMeta = (dir, source)=>{
    fs.writeFileSync(path.join(dir, "meta.json"), `${JSON.stringify({source, edited: false}, null, 4)}\n`)
}

const start = async ()=>{
    const collector = http.createServer((req, res)=>{
        req.resume()
        req.on("end", ()=>{
            res.writeHead(200, {"content-type": "application/json"})
            res.end("{\"partialSuccess\":{}}")
        })
    })
    try{
        await new Promise((resolve)=>collector.listen(0, "127.0.0.1", resolve))
        const collectorUrl = `http://127.0.0.1:${collector.address().port}`
        const loopDir = path.join(fixtures, "openai-chat", "draft-loop")
        const chatDir = path.join(fixtures, "openai-chat", "chat-turns")
        const logDir = path.join(fixtures, "recorder-log", "draft-loop-and-chat")
        const spanDir = path.join(fixtures, "otlp-json", "draft-loop-and-chat")
        const eventDir = path.join(fixtures, "gate-events", "draft-loop-run")
        for(const dir of [loopDir, chatDir, logDir, spanDir, eventDir]){
            fresh(dir)
        }
        const log = path.join(logDir, "recordings.jsonl")
        const spans = await background(["testbed/recorder.mjs", "11512", collectorUrl], {RECORD_DIR: spanDir, RECORDINGS: path.join(spanDir, ".log.jsonl")}, "http://127.0.0.1:11512")
        const provider = new TracerProvider({spanProcessors: [new BatchSpanProcessor({exporter: new OTLPTraceExporter({url: "http://127.0.0.1:11512/v1/traces"}), scheduledDelayMillis: 2000})]})
        const tracer = provider.getTracer("agent-gate-fixture-driver")

        const plain = await background(["testbed/recorder.mjs", "11510", ollama], {RECORDINGS: log}, "http://127.0.0.1:11510")
        await post("http://127.0.0.1:11510", "/v1/embeddings", {model: "nomic-embed-text", input: "demo shop returns policy"}, {})
        await stopChild(plain)

        const loopRec = await background(["testbed/recorder.mjs", "11510", ollama], {RECORD_DIR: loopDir, RECORDINGS: log}, "http://127.0.0.1:11510")
        console.log("loop run 1=>", (await runLoop("http://127.0.0.1:11510", tracer, false)).join(","))
        await stopChild(loopRec)
        const chatRec = await background(["testbed/recorder.mjs", "11510", ollama], {RECORD_DIR: chatDir, RECORDINGS: log}, "http://127.0.0.1:11510")
        console.log("chat turns=>", (await runChat("http://127.0.0.1:11510", tracer)).join(","))
        await stopChild(chatRec)
        const logOnly = await background(["testbed/recorder.mjs", "11510", ollama], {RECORDINGS: log}, "http://127.0.0.1:11510")
        console.log("loop run 2=>", (await runLoop("http://127.0.0.1:11510", tracer, false)).join(","))
        await stopChild(logOnly)
        await provider.forceFlush()
        await provider.shutdown()
        await new Promise((resolve)=>setTimeout(resolve, 500))
        await stopChild(spans)
        fs.rmSync(path.join(spanDir, ".log.jsonl"), {force: true})

        const events = path.join(eventDir, "events.jsonl")
        const proxy = await background(["src/cli/main.ts", "proxy", "--upstream", "ollama", "--port", "8797", "--policy", "samples/policy.yaml", "--record", events], {}, "http://127.0.0.1:8797/agent-gate/health")
        const quiet = new TracerProvider().getTracer("unused")
        console.log("through agent-gate, chat=>", (await runChat("http://127.0.0.1:8797", quiet)).join(","))
        console.log("through agent-gate, loop=>", (await runLoop("http://127.0.0.1:8797", quiet, true)).join(","))
        await stopChild(proxy)

        writeMeta(path.join(logDir), "testbed/otlp/record-public.mjs: testbed/recorder.mjs in front of Ollama; one embeddings call, the draft loop (13 identical calls, one trace), four chat turns (one trace each, baggage session), then the draft loop again")
        writeMeta(spanDir, "testbed/otlp/record-public.mjs: OTLP JSON from the OpenTelemetry JS SDK exporter during the same run. The chat turns have gen_ai chat spans with tokens; the loops have only bare HTTP client spans. The driver sets the span attributes itself")
        writeMeta(eventDir, "testbed/otlp/record-public.mjs: agent-gate proxy --record with samples/policy.yaml in front of Ollama; four chat turns, then the draft loop until it was refused")
        console.log("done=>", "fixtures written")
        collector.close()
        process.exit(0)
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        for(const child of children){
            child.kill()
        }
        collector.close()
        process.exit(1)
    }
}
start()
