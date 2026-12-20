import {describe, it, expect, afterEach} from "vitest"
import {spawn, type ChildProcess} from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import type {AddressInfo} from "node:net"
import {request} from "undici"
import {fixtureCase} from "../helpers/fixtures.ts"
import {fromFixture, startUpstream} from "../helpers/upstream.ts"

const fakeKey = "sk-" + "Qq7".repeat(8)
const closers: (()=>Promise<void> | void)[] = []

afterEach(async ()=>{
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

const freePort = async ()=>{
    const server = http.createServer()
    await new Promise<void>((resolve)=>server.listen(0, "127.0.0.1", ()=>resolve()))
    const port = (server.address() as AddressInfo).port
    await new Promise<void>((resolve)=>server.close(()=>resolve()))
    return port
}

const waitFor = async (check: ()=>Promise<boolean>, ms: number)=>{
    const until = Date.now() + ms
    while(Date.now() < until){
        if(await check().catch(()=>false)){
            return true
        }
        await new Promise((resolve)=>setTimeout(resolve, 100))
    }
    return false
}

describe("agent-gate proxy, as a process", ()=>{
    it("loads a YAML policy, stops the recorded loop, posts the webhook alert and records no key", async ()=>{
        const calls = fixtureCase("openai-chat", "draft-loop")
        const upstream = await startUpstream((index)=>fromFixture(calls[index]!))
        closers.push(upstream.close)
        const alerts: string[] = []
        const hook = http.createServer((req, res)=>{
            const chunks: Buffer[] = []
            req.on("data", (chunk: Buffer)=>chunks.push(chunk))
            req.on("end", ()=>{
                alerts.push(Buffer.concat(chunks).toString("utf8"))
                res.end("ok")
            })
        })
        await new Promise<void>((resolve)=>hook.listen(0, "127.0.0.1", ()=>resolve()))
        closers.push(()=>new Promise<void>((resolve)=>hook.close(()=>resolve())))
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-gate-cli-"))
        const policy = path.join(dir, "policy.yaml")
        const record = path.join(dir, "events.jsonl")
        fs.writeFileSync(policy, "actions:\n  exact_loop:\n    triggered: stop\n")
        const port = await freePort()
        const child: ChildProcess = spawn(process.execPath, ["src/cli/main.ts", "proxy", "--upstream", upstream.url, "--port", String(port), "--policy", policy, "--record", record], {
            env: {...process.env, AGENT_GATE_WEBHOOK_URL: `http://127.0.0.1:${(hook.address() as AddressInfo).port}/alerts`},
            stdio: ["ignore", "pipe", "pipe"]
        })
        let output = ""
        child.stdout?.on("data", (chunk: Buffer)=>{
            output += chunk.toString("utf8")
        })
        child.stderr?.on("data", (chunk: Buffer)=>{
            output += chunk.toString("utf8")
        })
        closers.push(()=>{
            child.kill("SIGTERM")
        })
        const base = `http://127.0.0.1:${port}`
        expect(await waitFor(async ()=>(await request(`${base}/agent-gate/health`)).statusCode === 200, 10000)).toBe(true)
        const statuses: number[] = []
        for(const item of calls.slice(0, 3)){
            const res = await request(`${base}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", authorization: `Bearer ${fakeKey}`, traceparent: String(item.meta.headers.traceparent)}, body: item.request})
            await res.body.dump()
            statuses.push(res.statusCode)
        }
        expect(statuses).toEqual([200, 200, 403])
        expect(await waitFor(async ()=>alerts.some((alert)=>alert.includes("\"severity\":\"critical\"")), 5000)).toBe(true)
        child.kill("SIGTERM")
        await new Promise((resolve)=>child.once("exit", resolve))
        const logged = fs.readFileSync(record, "utf8")
        expect(logged.split("\n").filter((line)=>line !== "").length).toBeGreaterThan(5)
        expect(logged).not.toContain(fakeKey)
        expect(output).not.toContain(fakeKey)
        expect(alerts.join("")).not.toContain(fakeKey)
        expect(output).toContain("agent-gate listening=>")
    }, 30000)
})
