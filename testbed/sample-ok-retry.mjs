import {spawn} from "node:child_process"
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import Anthropic from "@anthropic-ai/sdk"

const root = path.resolve(import.meta.dirname, "..")
const out = process.argv[2] || path.join(root, "samples", "ok-retry.jsonl")
const port = 8789
const recorded = path.join(root, "fixtures", "anthropic-messages", "plain-chat", "002-chat")
const okBody = fs.readFileSync(path.join(recorded, "response.txt"))
const failBody = Buffer.from(JSON.stringify({type: "error", error: {type: "api_error", message: "Internal server error"}}))
let seen = 0

const stub = http.createServer((req, res)=>{
    req.resume()
    req.on("end", ()=>{
        seen++
        if(seen <= 2){
            res.writeHead(500, {"content-type": "application/json"})
            res.end(failBody)
            return
        }
        res.writeHead(200, {"content-type": "application/json"})
        res.end(okBody)
    })
})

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
        const upstream = `http://127.0.0.1:${stub.address().port}`
        fs.mkdirSync(path.dirname(out), {recursive: true})
        fs.rmSync(out, {force: true})
        proxy = spawn("node", [path.join(root, "src", "cli", "main.ts"), "proxy", "--upstream", upstream, "--port", String(port), "--record", out], {cwd: root, stdio: "ignore"})
        await waitFor(`http://127.0.0.1:${port}/agent-gate/health`)
        const client = new Anthropic({baseURL: `http://127.0.0.1:${port}`, apiKey: "sample-not-a-key", maxRetries: 3})
        const body = JSON.parse(fs.readFileSync(path.join(recorded, "request.json"), "utf8"))
        const reply = await client.messages.create(body, {headers: {"x-agent-gate-run-id": "sample-ok-retry"}})
        console.log("upstream calls=>", seen, "final=>", reply.stop_reason)
        await new Promise((resolve)=>setTimeout(resolve, 200))
        proxy.kill()
        stub.close()
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        proxy?.kill()
        stub.close()
        process.exit(1)
    }
}
start()
