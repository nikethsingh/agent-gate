import {spawn} from "node:child_process"
import path from "node:path"
import fs from "node:fs"

const root = path.resolve(import.meta.dirname, "..")
const record = path.join(root, "testbed", ".recordings", `litellm-${Date.now()}.jsonl`)

const start = async ()=>{
    fs.mkdirSync(path.dirname(record), {recursive: true})
    const proxy = spawn(process.execPath, [path.join(root, "src/cli/main.ts"), "proxy", "--upstream", "ollama", "--port", "8831", "--policy", path.join(root, "samples/policy.yaml"), "--record", record], {cwd: root, stdio: ["ignore", "pipe", "pipe"]})
    await new Promise((resolve, reject)=>{
        const timer = setTimeout(()=>reject(new Error("proxy did not start")), 15000)
        proxy.stdout.on("data", (chunk)=>{
            if(String(chunk).includes("agent-gate listening=>")){
                clearTimeout(timer)
                resolve()
            }
        })
    })
    try{
        const run = spawn(path.join(root, "testbed/frameworks/.venv/bin/python"), [path.join(root, "testbed/litellm_hook_check.py")], {cwd: root, env: {...process.env, AGENT_GATE_URL: "http://127.0.0.1:8831"}, stdio: ["ignore", "pipe", "pipe"]})
        let output = ""
        run.stdout.on("data", (chunk)=>{
            output += chunk
        })
        await new Promise((resolve)=>run.on("exit", resolve))
        const result = JSON.parse(output.trim().split("\n").pop() || "{}")
        const events = fs.readFileSync(record, "utf8").split("\n").filter(Boolean).map((line)=>JSON.parse(line))
        const reported = events.filter((entry)=>entry.kind === "post_call" && entry.usage).length
        const leaked = fs.readFileSync(record, "utf8").includes("should-not-be-forwarded")
        const stop = (result.outcomes ?? []).find((item)=>item.stopped)
        const passed = Boolean(stop) && stop.status === 403 && reported >= 2 && !leaked && result.failed_open === 0
        console.log("LiteLLM hook gate: litellm.acompletion on Ollama, judged through Agent Gate's /agent-gate/v1/check")
        console.log(`  calls                   ${(result.outcomes ?? []).map((item)=>item.stopped ? `stopped (${item.status})` : "allowed").join(", ")}`)
        console.log(`  usage reported back     ${reported} call(s)`)
        console.log(`  authorization recorded  ${leaked ? "YES (bad)" : "no"}`)
        console.log(`Result: ${passed ? "PASS" : "FAIL"}`)
        process.exitCode = passed ? 0 : 1
    }finally{
        proxy.kill("SIGINT")
    }
}

start().catch((error)=>{
    console.log("error=>", error.message)
    process.exit(1)
})
