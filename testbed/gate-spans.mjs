import {spawn, execFileSync} from "node:child_process"
import path from "node:path"

const root = path.resolve(import.meta.dirname, "..")
const python = path.join(root, "testbed/frameworks/.venv/bin/python")

const waitFor = (child, text, ms)=>new Promise((resolve, reject)=>{
    const timer = setTimeout(()=>reject(new Error(`timed out waiting for ${text}`)), ms)
    child.stdout.on("data", (chunk)=>{
        if(String(chunk).includes(text)){
            clearTimeout(timer)
            resolve()
        }
    })
})

const start = async ()=>{
    execFileSync("docker", ["rm", "-f", "agent-gate-gate-collector"], {stdio: "ignore"})
    execFileSync("docker", ["run", "-d", "--name", "agent-gate-gate-collector", "-p", "127.0.0.1:4330:4318", "--add-host", "host.docker.internal:host-gateway", "-v", `${path.join(root, "testbed/harness/collector.yaml")}:/etc/otelcol-contrib/config.yaml:ro`, "otel/opentelemetry-collector-contrib:0.153.0"], {stdio: "ignore"})
    const sidecar = spawn(process.execPath, [path.join(root, "src/cli/main.ts"), "sidecar", "--port", "4320", "--host", "0.0.0.0", "--policy", path.join(root, "samples/policy.yaml"), "--cancel-url", "http://127.0.0.1:8930/cancel"], {cwd: root, stdio: ["ignore", "pipe", "pipe"], env: {...process.env, AGENT_GATE_TOKEN: ""}})
    let log = ""
    sidecar.stdout.on("data", (chunk)=>{
        log += chunk
    })
    try{
        await waitFor(sidecar, "agent-gate sidecar listening=>", 15000)
        await new Promise((resolve)=>setTimeout(resolve, 3000))
        const worker = spawn(python, [path.join(root, "testbed/harness/worker.py")], {cwd: root, stdio: ["ignore", "pipe", "pipe"]})
        let output = ""
        worker.stdout.on("data", (chunk)=>{
            output += chunk
        })
        await new Promise((resolve)=>worker.on("exit", resolve))
        const result = JSON.parse(output.trim().split("\n").pop() || "{}")
        const passed = result.outcome === "cancelled by Agent Gate" && result.cancel?.detector === "exact_loop"
        console.log("Span-mode gate: a Pydantic AI worker on Ollama, spans through an OpenTelemetry Collector to the Agent Gate sidecar")
        console.log(`  worker outcome          ${result.outcome}, after ${result.nodes} graph steps`)
        console.log(`  cancel received         ${result.cancel ? `${result.cancel.detector} (${result.cancel.signal}) for ${result.cancel.run_key}` : "none"}`)
        console.log(`  sidecar verdicts        ${(log.match(/verdict=>/g) ?? []).length}, cancels sent ${(log.match(/cancel sent=>/g) ?? []).length}`)
        console.log(`Result: ${passed ? "PASS" : "FAIL"}`)
        process.exitCode = passed ? 0 : 1
    }finally{
        sidecar.kill("SIGINT")
        execFileSync("docker", ["rm", "-f", "agent-gate-gate-collector"], {stdio: "ignore"})
    }
}

start().catch((error)=>{
    console.log("error=>", error.message)
    process.exit(1)
})
