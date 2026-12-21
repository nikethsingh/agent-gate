#!/usr/bin/env node
import {Command} from "commander"
import {request} from "undici"
import fs from "node:fs"
import {runProxy} from "./proxy.ts"
import {analyze, formatReport} from "./analyze.ts"
import {loadPolicy, loadPrices} from "./load.ts"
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
        const report = analyze(inputs, {policy: loadPolicy(options.policy), prices: loadPrices(options.prices), sessionAttribute: options.sessionAttribute})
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
