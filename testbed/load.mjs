import {spawn} from "node:child_process"
import http from "node:http"
import path from "node:path"
import {Agent, request} from "undici"

const root = path.resolve(import.meta.dirname, "..")
const concurrency = Number(process.argv[2] || 200)
const rounds = Number(process.argv[3] || 3)
const chunks = 20
const gapMs = 5
const port = 8792

const event = (index)=>`data: ${JSON.stringify({id: "c1", object: "chat.completion.chunk", choices: [{index: 0, delta: {content: `token${index} `}}]})}\n\n`
const finalEvent = `data: ${JSON.stringify({id: "c1", object: "chat.completion.chunk", choices: [], usage: {prompt_tokens: 12, completion_tokens: chunks, total_tokens: 12 + chunks}})}\n\ndata: [DONE]\n\n`
const expected = Array.from({length: chunks}, (_, index)=>event(index)).join("") + finalEvent

const stub = http.createServer((req, res)=>{
    req.resume()
    req.on("end", async ()=>{
        res.writeHead(200, {"content-type": "text/event-stream"})
        for(let index = 0; index < chunks; index++){
            res.write(event(index))
            await new Promise((resolve)=>setTimeout(resolve, gapMs))
        }
        res.end(finalEvent)
    })
})

const dispatcher = new Agent({connections: concurrency * 2})

const one = async (base, index, round)=>{
    const started = performance.now()
    const body = JSON.stringify({model: "stub", stream: true, stream_options: {include_usage: true}, messages: [{role: "user", content: `load ${round}-${index}`}]})
    const res = await request(`${base}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", "x-agent-gate-run-id": `load-${round}-${index}`}, body, dispatcher})
    const text = await res.body.text()
    return {ms: performance.now() - started, ok: res.statusCode === 200 && text === expected}
}

const batch = async (base)=>{
    const results = []
    for(let round = 0; round < rounds; round++){
        results.push(...await Promise.all(Array.from({length: concurrency}, (_, index)=>one(base, index, round))))
    }
    const times = results.map((item)=>item.ms).sort((a, b)=>a - b)
    const at = (q)=>times[Math.min(times.length - 1, Math.floor(q * times.length))].toFixed(0)
    return {calls: results.length, exact: results.filter((item)=>item.ok).length, p50: at(0.5), p95: at(0.95), max: times[times.length - 1].toFixed(0)}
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
    throw new Error("Agent Gate did not start")
}

const start = async ()=>{
    let proxy = null
    try{
        await new Promise((resolve)=>stub.listen(0, "127.0.0.1", resolve))
        const direct = `http://127.0.0.1:${stub.address().port}`
        proxy = spawn("node", [path.join(root, "src", "cli", "main.ts"), "proxy", "--upstream", direct, "--port", String(port), "--policy", path.join(root, "samples", "policy.yaml")], {cwd: root, stdio: "ignore"})
        await waitFor(`http://127.0.0.1:${port}/agent-gate/health`)
        const before = await batch(direct)
        const through = await batch(`http://127.0.0.1:${port}`)
        const health = await (await fetch(`http://127.0.0.1:${port}/agent-gate/health`)).json()
        console.log(`load=> ${concurrency} concurrent streams x ${rounds} rounds, ${chunks} chunks ${gapMs}ms apart`)
        console.log("direct=>", JSON.stringify(before))
        console.log("through agent-gate=>", JSON.stringify(through))
        console.log("agent-gate=>", JSON.stringify({judged: health.judged, refused: health.refused, failOpen: health.failOpen, slowDecisions: health.slowDecisions, upstreamErrors: health.upstreamErrors}))
        const pass = through.exact === through.calls && health.failOpen === 0 && health.refused === 0
        console.log(pass ? "PASS" : "FAIL")
        proxy.kill()
        stub.close()
        process.exit(pass ? 0 : 1)
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        proxy?.kill()
        stub.close()
        process.exit(1)
    }
}
start()
