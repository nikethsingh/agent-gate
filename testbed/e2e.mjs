import {spawn} from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dirname, "..")
const port = Number(process.env.GATE_PORT || 8798)
const maxLoopCalls = Number(process.env.MAX_LOOP_CALLS || 4)
const examples = ["langgraph-loop.mjs", "openai-agents-loop.mjs"]

const runExample = (file, mode)=>new Promise((resolve)=>{
    const child = spawn("node", [file, mode], {cwd: path.join(root, "examples"), env: {...process.env, AGENT_GATE_BASE_URL: `http://127.0.0.1:${port}/v1`}})
    let output = ""
    child.stdout.on("data", (chunk)=>{
        output += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk)=>{
        output += chunk.toString("utf8")
    })
    child.on("exit", (code)=>{
        const line = output.split("\n").find((item)=>item.startsWith("result=>")) ?? ""
        const calls = Number(/modelCalls:\s*(\d+)/.exec(line)?.[1] ?? -1)
        const replies = Number(/modelReplies:\s*(\d+)/.exec(line)?.[1] ?? -1)
        const stopped = /stopped:\s*true/.test(line)
        resolve({code, calls, replies, stopped, answered: output.includes("answer=>")})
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

const row = (label, value, verdict)=>{
    console.log(`  ${label.padEnd(38)} ${String(value).padEnd(30)} ${verdict}`)
}

const start = async ()=>{
    let proxy = null
    try{
        if(!fs.existsSync(path.join(root, "examples", "node_modules"))){
            console.log("INCONCLUSIVE: run npm install --prefix examples first")
            process.exit(2)
        }
        const ollama = await fetch("http://127.0.0.1:11434/api/tags").catch(()=>null)
        if(!ollama || !ollama.ok){
            console.log("INCONCLUSIVE: Ollama is not answering on 127.0.0.1:11434")
            process.exit(2)
        }
        proxy = spawn("node", [path.join(root, "src", "cli", "main.ts"), "proxy", "--upstream", "ollama", "--port", String(port), "--policy", path.join(root, "samples", "policy.yaml")], {cwd: root, stdio: "ignore"})
        await waitFor(`http://127.0.0.1:${port}/agent-gate/health`)
        console.log(`End-to-end check: example agents on Ollama through Agent Gate on :${port}`)
        let pass = true
        for(const file of examples){
            const loop = await runExample(file, "loop")
            const loopPass = loop.stopped && loop.replies >= 0 && loop.replies < maxLoopCalls
            row(`${file} loop`, `${loop.replies} calls reached the model`, loopPass ? "PASS" : "FAIL")
            const ok = await runExample(file, "ok")
            const okPass = !ok.stopped && ok.answered && ok.code === 0
            row(`${file} ok (progress changes)`, ok.answered ? `answered after ${ok.replies} calls` : "did not finish", okPass ? "PASS" : "FAIL")
            pass = pass && loopPass && okPass
        }
        const health = await (await fetch(`http://127.0.0.1:${port}/agent-gate/health`)).json()
        row("Agent Gate", `refused ${health.refused}, fail-open ${health.failOpen}`, health.failOpen === 0 ? "" : "FAIL")
        pass = pass && health.failOpen === 0
        console.log(`Result: ${pass ? "PASS" : "FAIL"}`)
        proxy.kill()
        process.exit(pass ? 0 : 1)
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        proxy?.kill()
        process.exit(1)
    }
}
start()
