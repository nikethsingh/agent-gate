#!/usr/bin/env node
import {Command} from "commander"
import {request} from "undici"
import fs from "node:fs"
import {runProxy} from "./proxy.ts"
import {analyze, formatReport} from "./analyze.ts"
import {dashboardFile, loadPolicy, resolvePrices, updatedPricesFile} from "./load.ts"
import {slimPrices} from "../core/prices.ts"
import {limitsPatch} from "./limits.ts"
import {parseSince, recordToOtlp} from "./export.ts"
import {attributes, parseHeaders} from "../telemetry/otlp.ts"
import path from "node:path"
import {loadEnv} from "./env.ts"
import {createInspector} from "./inspect.ts"

const program = new Command()

program.name("agent-gate").description("Stops runaway AI agent runs before their next model call, and explains every stop").version("0.1.0")

program.command("proxy")
    .description("run the thin proxy in front of a model API: OpenAI chat completions (and compatible APIs) or Anthropic Messages")
    .requiredOption("--upstream <url or provider>", "the model API to forward to: an address such as http://127.0.0.1:11434, or a provider name such as ollama, anthropic, openai, xai")
    .option("--port <port>", "port to listen on", "8787")
    .option("--host <host>", "address to listen on", "127.0.0.1")
    .option("--policy <file>", "policy YAML file")
    .option("--prices <file>", "LiteLLM model price table (JSON)")
    .option("--record <file>", "append Agent Gate's events (hashes, counts and tokens, never bodies) to this JSONL file")
    .option("--body-limit <bytes>", "largest request body accepted; larger ones get a 413", String(64 * 1024 * 1024))
    .option("--shadow", "watch only: every stop becomes a warning, so nothing is ever refused")
    .option("--otlp-endpoint <url>", "send model call spans and loop and stop events over OTLP/HTTP JSON to this collector, such as http://127.0.0.1:4318")
    .option("--otlp", "the same, to the collector named in OTEL_EXPORTER_OTLP_ENDPOINT. Without --otlp or --otlp-endpoint nothing is sent, whatever the environment says")
    .option("--otlp-metrics", "also push the metrics over OTLP every 15 seconds (Prometheus can scrape /agent-gate/metrics instead)")
    .option("--unknown-models <rule>", "how to price a model missing from the price table: highest (the most expensive first-party rate) or zero. Default: zero when the upstream is on this machine, otherwise highest")
    .action(async (options)=>{
        await runProxy(options)
    })

program.command("inspect")
    .description("watch a new tool's calls without judging them, and print which shape matched, which labels fired, the header names it sends (never their values) and a draft client profile")
    .requiredOption("--upstream <url or provider>", "the model API to forward to: an address, or a provider name such as ollama, anthropic, openai, xai")
    .option("--port <port>", "port to listen on", "8787")
    .option("--host <host>", "address to listen on", "127.0.0.1")
    .option("--policy <file>", "policy YAML file, for extra client profiles and providers")
    .option("--name <client>", "name to use in the draft profile", "my-client")
    .action(async (options: {upstream: string, port: string, host: string, policy?: string, name: string})=>{
        const inspector = createInspector()
        console.log("inspect=>", "send a few calls from the tool, then press Ctrl+C for the summary. Calls are read but never stopped")
        await runProxy({upstream: options.upstream, port: options.port, host: options.host, policy: options.policy, bodyLimit: String(64 * 1024 * 1024)}, {
            observeOnly: true,
            inspect: (entry)=>{
                inspector.add(entry)
                console.log("call=>", inspector.line(entry))
            },
            onStop: ()=>{
                console.log(inspector.summary(options.name))
            }
        })
    })

program.command("analyze")
    .description("run the detectors over OTLP JSON files, the test bed recorder's log or the proxy's --record log")
    .argument("<files...>", "files to analyse")
    .option("--json", "print the report as JSON")
    .option("--policy <file>", "policy YAML file, to see what it would have done")
    .option("--prices <file>", "LiteLLM model price table (JSON), to price spend and waste")
    .option("--session-attribute <name>", "span attribute that holds the session id", "session.id")
    .action((files: string[], options: {json?: boolean, policy?: string, prices?: string, sessionAttribute: string})=>{
        const inputs = files.map((file)=>({file, text: fs.readFileSync(file, "utf8")}))
        const report = analyze(inputs, {policy: loadPolicy(options.policy), prices: resolvePrices(options.prices).index, sessionAttribute: options.sessionAttribute})
        console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report))
    })

program.command("clear")
    .description("clear a deny on a run, session or agent key in a running proxy")
    .argument("<key>", "the key from the alert or refusal, such as run:hdr:my-run, trace:4bf92f35..., or just the run id you sent, such as my-run")
    .option("--url <url>", "the proxy's address", "http://127.0.0.1:8787")
    .action(async (key: string, options: {url: string})=>{
        const token = process.env.AGENT_GATE_ADMIN_TOKEN
        if(!token){
            console.log("error=>", "set AGENT_GATE_ADMIN_TOKEN to the proxy's admin token")
            process.exit(1)
        }
        const res = await request(`${options.url}/agent-gate/clear`, {method: "POST", headers: {"content-type": "application/json", "x-agent-gate-admin-token": token}, body: JSON.stringify({key})})
        const data = await res.body.json() as {cleared?: string[], error?: {message: string}}
        if(res.statusCode !== 200){
            console.log("error=>", data.error?.message ?? `HTTP ${res.statusCode}`)
            process.exit(1)
        }
        console.log("cleared=>", (data.cleared ?? []).join(", ") || "nothing was denied under that key")
    })

const adminCall = async (url: string, method: "GET" | "PUT", body?: unknown)=>{
    const token = process.env.AGENT_GATE_ADMIN_TOKEN
    if(!token){
        console.log("error=>", "set AGENT_GATE_ADMIN_TOKEN to the proxy's admin token")
        process.exit(1)
    }
    const res = await request(url, {method, headers: {"content-type": "application/json", "x-agent-gate-admin-token": token}, body: body === undefined ? undefined : JSON.stringify(body)})
    const data = await res.body.json() as Record<string, unknown> & {error?: {message: string}}
    if(res.statusCode !== 200){
        console.log("error=>", data.error?.message ?? `HTTP ${res.statusCode}`)
        process.exit(1)
    }
    return data
}

const limits = program.command("limits").description("show or change a running proxy's limits, with no restart. Changes last until the proxy stops; put lasting ones in the policy file")

limits.command("show")
    .description("print the limits the proxy is using now")
    .option("--url <url>", "the proxy's address", "http://127.0.0.1:8787")
    .action(async (options: {url: string})=>{
        const data = await adminCall(`${options.url}/agent-gate/limits`, "GET")
        console.log(JSON.stringify(data, null, 2))
    })

limits.command("set")
    .description("change limits in a running proxy. Use off to remove an optional limit")
    .option("--url <url>", "the proxy's address", "http://127.0.0.1:8787")
    .option("--scope <scope>", "run, call, session or agent", "run")
    .option("--agent <name>", "change this agent only")
    .option("--model-calls <n>")
    .option("--tool-calls <n>")
    .option("--wall-clock <duration>", "such as 30m")
    .option("--idle-timeout <duration>", "a quiet run starts over after this long, such as 10m")
    .option("--spend-usd <usd>")
    .option("--total-tokens <n>")
    .option("--input-tokens <n>")
    .option("--output-tokens <n>")
    .option("--max-input-tokens <n>", "per call, with --scope call")
    .option("--max-output-tokens <n>", "per call, with --scope call")
    .option("--max-duration <duration>", "per call, with --scope call: cuts off a call that runs longer")
    .option("--window <duration>", "the window for --scope session or agent")
    .option("--shadow <on|off>", "turn shadow mode on or off")
    .option("--loops <action>", "what an exact loop does: observe, warn or stop")
    .action(async (options: Record<string, unknown> & {url: string})=>{
        const patch = limitsPatch(options)
        const data = await adminCall(`${options.url}/agent-gate/limits`, "PUT", patch)
        console.log("limits changed=>", JSON.stringify(patch))
        console.log(JSON.stringify({caps: data.caps, shadow: data.shadow}, null, 2))
    })

program.command("demo")
    .description("see Agent Gate stop a looping agent in under a minute: a fake model, a stuck agent and a healthy one, no keys and no network")
    .option("--port <port>", "port for the demo proxy", "8787")
    .option("--host <host>", "address to listen on", "127.0.0.1")
    .option("--once", "exit when the two agents are done instead of keeping the proxy up for the dashboard")
    .option("--otlp-endpoint <url>", "also send spans and events to this OTLP/HTTP collector")
    .action(async (options: {port: string, host: string, once?: boolean, otlpEndpoint?: string})=>{
        const {runDemo} = await import("./demo.ts")
        await runDemo(options)
        process.exit(0)
    })

program.command("export")
    .description("send a proxy --record log to your own OpenTelemetry collector or any OTLP/HTTP backend: model calls as spans, warnings, stops, clears and limit changes as log events")
    .argument("<files...>", "--record JSONL files")
    .option("--endpoint <url>", "OTLP/HTTP base address, such as http://127.0.0.1:4318. Default: OTEL_EXPORTER_OTLP_ENDPOINT")
    .option("--since <time>", "only records from this time on: an ISO time or a span such as 30m, 6h, 7d")
    .option("--dry-run", "read and convert, print what would be sent, send nothing")
    .action(async (files: string[], options: {endpoint?: string, since?: string, dryRun?: boolean})=>{
        const since = parseSince(options.since)
        const endpoint = (options.endpoint || process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "").replace(/\/+$/, "")
        if(!endpoint && !options.dryRun){
            console.log("error=>", "give --endpoint or set OTEL_EXPORTER_OTLP_ENDPOINT")
            process.exit(1)
        }
        const headers = {"content-type": "application/json", ...parseHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS)}
        const resource = {attributes: attributes({"service.name": process.env.OTEL_SERVICE_NAME || "agent-gate", "service.version": "0.1.0", ...parseHeaders(process.env.OTEL_RESOURCE_ATTRIBUTES)})}
        const scope = {name: "agent-gate", version: "0.1.0"}
        const totals = {spans: 0, logs: 0, skipped: 0, refused: 0}
        const post = async (path: string, payload: unknown, count: number)=>{
            const res = await request(`${endpoint}${path}`, {method: "POST", headers, body: JSON.stringify(payload)})
            const body = await res.body.text()
            if(res.statusCode < 200 || res.statusCode >= 300){
                totals.refused += count
                console.log("refused=>", JSON.stringify({path, status: res.statusCode, detail: body.slice(0, 300)}))
            }
        }
        for(const file of files){
            const batch = recordToOtlp(fs.readFileSync(file, "utf8"), {since})
            totals.spans += batch.spans.length
            totals.logs += batch.logs.length
            totals.skipped += batch.skipped
            if(options.dryRun){
                continue
            }
            for(let index = 0; index < batch.spans.length; index += 500){
                const spans = batch.spans.slice(index, index + 500)
                await post("/v1/traces", {resourceSpans: [{resource, scopeSpans: [{scope, spans}]}]}, spans.length)
            }
            for(let index = 0; index < batch.logs.length; index += 500){
                const logRecords = batch.logs.slice(index, index + 500)
                await post("/v1/logs", {resourceLogs: [{resource, scopeLogs: [{scope, logRecords}]}]}, logRecords.length)
            }
        }
        console.log(options.dryRun ? "would export=>" : "exported=>", JSON.stringify({...totals, endpoint: endpoint || null, note: "backends refuse records older than their retention or ingestion window; refused counts them"}))
    })

program.command("dashboard")
    .description("the Grafana dashboard for Agent Gate's metrics")
    .command("print")
    .description("print the dashboard JSON, to import into a Grafana you already run (Dashboards, New, Import)")
    .action(()=>{
        process.stdout.write(fs.readFileSync(dashboardFile, "utf8"))
    })

const prices = program.command("prices").description("the model price table used for spend caps")

prices.command("update")
    .description("download LiteLLM's current price table and keep the chat model prices in ~/.agent-gate/prices.json, which the proxy then uses")
    .option("--url <url>", "where to download the table from", "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json")
    .option("--out <file>", "where to write it", updatedPricesFile())
    .action(async (options: {url: string, out: string})=>{
        const res = await request(options.url, {method: "GET"})
        if(res.statusCode !== 200){
            await res.body.dump()
            console.log("error=>", `HTTP ${res.statusCode} from ${options.url}`)
            process.exit(1)
        }
        const slim = slimPrices(await res.body.json())
        const count = Object.keys(slim).length
        if(count < 100){
            console.log("error=>", `the download had only ${count} priced chat models, so the old table was kept`)
            process.exit(1)
        }
        fs.mkdirSync(path.dirname(path.resolve(options.out)), {recursive: true})
        fs.writeFileSync(options.out, `${JSON.stringify(slim)}\n`)
        console.log("prices updated=>", JSON.stringify({models: count, file: options.out}))
    })

prices.command("show")
    .description("say which price table the proxy would use and how a model is priced")
    .argument("[model]", "a model name to look up")
    .option("--prices <file>", "LiteLLM model price table (JSON)")
    .action((model: string | undefined, options: {prices?: string})=>{
        const resolved = resolvePrices(options.prices)
        const perMillion = (value: number | null | undefined)=>value === null || value === undefined ? null : Math.round(value * 1e6 * 10000) / 10000
        console.log("price table=>", JSON.stringify({from: resolved.source, models: resolved.index.size, highest_per_million: resolved.index.highest ? {input: perMillion(resolved.index.highest.input), output: perMillion(resolved.index.highest.output)} : null}))
        if(model){
            const found = resolved.index.price(model)
            console.log("model=>", JSON.stringify(found ? {model, per_million: {input: perMillion(found.input), output: perMillion(found.output), cache_read: perMillion(found.cachedInput), cache_write: perMillion(found.cacheWriteInput)}} : {model, found: false, note: "priced at the highest rate when the upstream is not on this machine, otherwise at zero"}))
        }
    })

const start = async ()=>{
    try{
        loadEnv(process.cwd())
        await program.parseAsync(process.argv)
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        process.exit(1)
    }
}
start()
