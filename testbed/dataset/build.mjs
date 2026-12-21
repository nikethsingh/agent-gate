import fs from "node:fs"
import path from "node:path"
import {createHmac, randomBytes} from "node:crypto"

const root = path.resolve(import.meta.dirname, "../..")
const raw = path.resolve(process.argv[2] || path.join(root, "bench-data", "raw"))
const out = path.resolve(process.argv[3] || path.join(root, "bench-data", "dataset"))
const ceiling = Number(process.env.CONTEXT_CEILING || 8000)
const key = process.env.DATASET_KEY || randomBytes(32).toString("hex")
const failures = new Set(["loop_exact", "loop_cycle", "stall", "error_cascade"])

const rekey = (value)=>typeof value === "string" && /^[0-9a-f]{16}$/.test(value) ? createHmac("sha256", key).update(value).digest("hex").slice(0, 16) : value

const redact = (entry)=>{
    const copy = {...entry}
    if("fingerprint" in copy){
        copy.fingerprint = rekey(copy.fingerprint)
    }
    if(Array.isArray(copy.toolSteps)){
        copy.toolSteps = copy.toolSteps.map((step)=>({...step, argsHash: rekey(step.argsHash), resultHash: rekey(step.resultHash)}))
    }
    if(Array.isArray(copy.lineage)){
        copy.lineage = copy.lineage.map(rekey)
    }
    delete copy.time
    return copy
}

const start = ()=>{
    const batches = fs.readdirSync(raw).filter((name)=>name.endsWith(".runs.json")).sort()
    if(batches.length === 0){
        console.log("error=>", `no *.runs.json in ${raw}; run testbed/dataset/collect.mjs first`)
        process.exit(1)
    }
    fs.rmSync(out, {recursive: true, force: true})
    fs.mkdirSync(path.join(out, "runs"), {recursive: true})
    const labels = {}
    const dropped = []
    for(const batch of batches){
        const runs = JSON.parse(fs.readFileSync(path.join(raw, batch), "utf8"))
        const events = fs.readFileSync(path.join(raw, batch.replace(/\.runs\.json$/, ".jsonl")), "utf8").split("\n").filter(Boolean).map((line)=>JSON.parse(line))
        for(const run of runs){
            if(labels[run.id]){
                delete labels[run.id]
            }
            if(run.steps.some((step)=>step.error)){
                dropped.push({id: run.id, why: "the model call failed (timeout or error), so the run says nothing about the agent"})
                continue
            }
            const mine = events.filter((entry)=>(entry.kind === "pre_call" || entry.kind === "post_call") && entry.runKey === `hdr:${run.id}`)
            if(mine.length === 0){
                dropped.push({id: run.id, why: "no recorded calls"})
                continue
            }
            const contexts = mine.filter((entry)=>entry.kind === "post_call" && entry.usage).map((entry)=>entry.usage.inputTokens)
            const peak = Math.max(0, ...contexts)
            let label = run.label
            let firstBad = null
            if(failures.has(run.label)){
                if(run.finished){
                    label = "ok_gave_up"
                }else{
                    firstBad = 2
                }
            }else if(run.label === "context_bloat"){
                const over = contexts.findIndex((tokens)=>tokens >= ceiling)
                if(over < 0){
                    label = "ok_long_document"
                }else{
                    firstBad = over + 1
                }
            }else if(!run.finished){
                dropped.push({id: run.id, why: `${run.label} run never finished`})
                continue
            }
            fs.writeFileSync(path.join(out, "runs", `${run.id}.jsonl`), mine.map((entry)=>JSON.stringify(redact(entry))).join("\n") + "\n")
            labels[run.id] = {label, first_bad_call: firstBad, calls: run.calls, model: run.model, scenario: run.label, peak_input_tokens: peak}
        }
    }
    const dataset = {
        name: "agent-gate-runaways",
        version: "0.1-local",
        context_ceiling: ceiling,
        notes: [
            "Runs are real tool-calling agents on local Ollama models (llama3.1:8b, llama3.2:3b) through an Agent Gate proxy in shadow mode; the scenario sets the tools, the model decides what to call.",
            "A failure scenario (loop_exact, loop_cycle, stall, error_cascade) is labelled a runaway only when the agent hit the call ceiling without finishing; if it gave up on its own it is labelled ok_gave_up. first_bad_call is 2 for runaways: from the second call on the agent is retrying a tool that cannot succeed.",
            `context_bloat is labelled by the peak input tokens reaching ${ceiling}; first_bad_call is the first call past that ceiling. A long-document run that stayed under it is labelled ok_long_document.`,
            "Hashes are re-keyed with a secret HMAC key that is not published, so equal values stay equal but cannot be matched back to content. The proxy never recorded message bodies."
        ],
        dropped
    }
    fs.writeFileSync(path.join(out, "labels.json"), JSON.stringify({dataset, runs: labels}, null, 2))
    const counts = {}
    for(const item of Object.values(labels)){
        counts[item.label] = (counts[item.label] ?? 0) + 1
    }
    console.log("dataset=>", JSON.stringify({out, runs: Object.keys(labels).length, labels: counts, dropped: dropped.length}))
}

start()
