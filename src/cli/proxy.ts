import {buildProxy} from "../proxy/server.ts"
import {createCore} from "../core/core.ts"
import {createAlertSink} from "../notify/index.ts"
import {loadPolicy, openEventLog, resolvePrices} from "./load.ts"
import {clientProfiles, providers, resolveUpstream, withClientDefaults} from "./audiences.ts"
import {buildLabelRules} from "../core/identity.ts"
import type {InspectEntry} from "../proxy/server.ts"
import {createLimits} from "./limits.ts"
import {buildSidecar} from "../sidecar/server.ts"
import {openaiCompatibleModel} from "../judges/judges.ts"
import {cancelTargets} from "./sidecar.ts"
import type {Policy} from "../core/policy.ts"
import {detectorNames} from "../core/events.ts"
import fs from "node:fs"
import {isIP} from "node:net"
import {createOtlpExporter, parseHeaders} from "../telemetry/otlp.ts"
import {createGateMetrics} from "../proxy/metrics.ts"

export type ProxyCommand = {
    upstream: string
    port: string
    host: string
    policy?: string
    prices?: string
    record?: string
    bodyLimit: string
    shadow?: boolean
    unknownModels?: string
    otlpEndpoint?: string
    otlp?: boolean
    otlpMetrics?: boolean
    spansPort?: string
    cancelUrl?: string
}

const loopback = (host: string)=>host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.")

export const transportWarnings = (host: string, upstream: string, token: string | undefined)=>{
    const warnings: string[] = []
    if(!loopback(host) && !token){
        warnings.push(`listening on ${host} without AGENT_GATE_TOKEN: anyone who can reach this port can send calls through it with their own key`)
    }
    const target = new URL(upstream)
    if(target.protocol === "http:" && !loopback(target.hostname)){
        warnings.push(`the upstream ${target.origin} is plain HTTP off this machine: API keys and prompts cross the network unencrypted`)
    }
    return warnings
}

export const selfHosted = (hostname: string)=>{
    const host = hostname.replace(/^\[|\]$/g, "").toLowerCase()
    const kind = isIP(host)
    if(kind === 4){
        return /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host)
    }
    if(kind === 6){
        return host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)
    }
    return host === "localhost" || !host.includes(".") || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")
}

export const judgeSetup = (config: NonNullable<Policy["judges"]>)=>{
    const host = new URL(config.endpoint).hostname
    if(!selfHosted(host) && !config.allow_off_box){
        throw new Error(`judges.endpoint ${new URL(config.endpoint).origin} is off this machine and network, and judges read prompts and tool results. Set judges.allow_off_box: true to send them there, or use a local model such as Ollama`)
    }
    if(!selfHosted(host)){
        console.log("warning=>", `judges send prompts and tool results to ${new URL(config.endpoint).origin} (judges.allow_off_box is on)`)
    }
    console.log("judges=>", JSON.stringify({endpoint: new URL(config.endpoint).origin, model: config.model, embedding_model: config.embedding_model, semantic_loop: config.semantic_loop.enabled, goal_drift: config.goal_drift.enabled, false_done: config.false_done.enabled, note: "judges run after each call is allowed, keep content in memory only, and only ever warn"}))
    return {
        settings: {
            maxQueue: config.max_queue,
            semanticLoop: config.semantic_loop,
            goalDrift: config.goal_drift,
            falseDone: {enabled: config.false_done.enabled, requiredTools: config.false_done.required_tools}
        },
        model: openaiCompatibleModel({endpoint: config.endpoint, model: config.model, embeddingModel: config.embedding_model, apiKey: config.api_key_env ? process.env[config.api_key_env] : undefined, timeoutMs: config.timeout_s * 1000})
    }
}

export const unknownModelRule = (given: string | undefined, upstream: string): "highest" | "zero"=>{
    if(given === "highest" || given === "zero"){
        return given
    }
    if(given !== undefined){
        throw new Error(`--unknown-models must be highest or zero, not ${given}`)
    }
    return selfHosted(new URL(upstream).hostname) ? "zero" : "highest"
}

const restartOnly = (policy: Policy)=>JSON.stringify([policy.identity, policy.clients, policy.providers])

export const runProxy = async (command: ProxyCommand, extra: {inspect?: (entry: InspectEntry)=>void, observeOnly?: boolean, onStop?: ()=>void} = {})=>{
    const prepare = (loaded: Policy): Policy=>{
        const withDefaults = withClientDefaults(loaded)
        const watched = command.shadow ? {...withDefaults, shadow: true} : withDefaults
        return extra.observeOnly ? {...watched, actions: Object.fromEntries(detectorNames.map((name)=>[name, {approaching: "observe" as const, triggered: "observe" as const}])) as Policy["actions"], agents: {}} : watched
    }
    const policy = prepare(loadPolicy(command.policy))
    const upstream = resolveUpstream(command.upstream, providers(policy))
    const profiles = clientProfiles(policy)
    for(const warning of transportWarnings(command.host, upstream.url, process.env.AGENT_GATE_TOKEN || undefined)){
        console.log("warning=>", warning)
    }
    const resolved = resolvePrices(command.prices)
    const prices = resolved.index
    if(prices.size === 0){
        console.log("warning=>", "no price table, so spend caps are off: every call counts as $0. Run agent-gate prices update, or pass --prices with LiteLLM's model_prices_and_context_window.json. Call, token, time and loop limits still apply (token caps need the provider to report usage)")
    }
    const unknownModels = unknownModelRule(command.unknownModels, upstream.url)
    if(policy.shadow){
        console.log("shadow mode=>", "Agent Gate only warns and never stops a call. Drop --shadow to turn stopping on")
    }
    const core = createCore({policy, prices, unknownModels})
    const limits = createLimits(core, policy)
    const reload = (reason: string)=>{
        if(!command.policy || extra.observeOnly){
            return
        }
        let fresh: Policy
        try{
            fresh = prepare(loadPolicy(command.policy))
        }catch(error){
            console.log("policy not reloaded=>", JSON.stringify({reason, error: error instanceof Error ? error.message : String(error), note: "the previous policy stays in force"}))
            return
        }
        const result = limits.reload(fresh)
        if(!result.ok){
            console.log("policy not reloaded=>", JSON.stringify({reason, error: result.error, note: "the previous policy stays in force"}))
            return
        }
        console.log("policy reloaded=>", JSON.stringify({reason, file: command.policy, kept_runtime_changes: result.changes}))
        if(restartOnly(fresh) !== restartOnly(policy)){
            console.log("warning=>", "identity, clients and providers in the policy file changed. Those take effect only after a restart")
        }
    }
    if(command.policy && !extra.observeOnly){
        fs.watchFile(command.policy, {interval: 1000}, (current, previous)=>{
            if(current.mtimeMs !== previous.mtimeMs){
                reload("file changed")
            }
        })
        process.on("SIGHUP", ()=>reload("SIGHUP"))
    }
    const eventLog = command.record ? openEventLog(command.record) : null
    const notifier = createAlertSink({notify: policy.notify, onClear: (key, who)=>{
        const cleared = core.clear(key)
        console.log("deny cleared=>", JSON.stringify({key, cleared, by: who}))
        eventLog?.write({type: "audit", ts: Date.now(), action: "clear", key, cleared, by: who})
        return cleared
    }})
    const providerName = upstream.provider ?? new URL(upstream.url).hostname
    const metrics = createGateMetrics(providerName)
    const otlpEndpoint = command.otlpEndpoint || (command.otlp ? process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "" : "")
    if(command.otlp && !otlpEndpoint){
        throw new Error("--otlp needs OTEL_EXPORTER_OTLP_ENDPOINT, or pass --otlp-endpoint <url>")
    }
    const pushMetrics = (command.otlpMetrics || process.env.OTEL_METRICS_EXPORTER === "otlp") && process.env.OTEL_METRICS_EXPORTER !== "none"
    let refreshGauges = ()=>{}
    const otlp = otlpEndpoint && !extra.observeOnly ? createOtlpExporter({
        prepare: ()=>refreshGauges(),
        endpoint: otlpEndpoint,
        headers: parseHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS),
        serviceName: process.env.OTEL_SERVICE_NAME || "agent-gate",
        resource: parseHeaders(process.env.OTEL_RESOURCE_ATTRIBUTES),
        registry: pushMetrics ? metrics.registry : undefined,
        traces: process.env.OTEL_TRACES_EXPORTER !== "none",
        logs: process.env.OTEL_LOGS_EXPORTER !== "none"
    }) : undefined
    if(otlp){
        console.log("otlp=>", JSON.stringify({endpoint: new URL(otlpEndpoint).origin, signals: [process.env.OTEL_TRACES_EXPORTER === "none" ? null : "traces", process.env.OTEL_LOGS_EXPORTER === "none" ? null : "logs", pushMetrics ? "metrics" : null].filter(Boolean), note: "spans, events and metrics carry names, counts and hashes, never prompts or keys"}))
    }
    const judges = policy.judges?.enabled && !extra.observeOnly ? judgeSetup(policy.judges) : undefined
    const built = buildProxy({
        upstream: upstream.url,
        rules: buildLabelRules(profiles),
        inspect: extra.inspect,
        core,
        identity: policy.identity,
        notify: (alert)=>{
            void notifier.send(alert)
        },
        record: eventLog ? eventLog.write : undefined,
        token: process.env.AGENT_GATE_TOKEN || undefined,
        adminToken: process.env.AGENT_GATE_ADMIN_TOKEN || undefined,
        bodyLimit: Number(command.bodyLimit),
        limits: extra.observeOnly ? undefined : limits.control,
        provider: providerName,
        ack: notifier.ack,
        judges,
        metrics,
        otlp
    })
    const app = built.app
    refreshGauges = built.refreshGauges
    const spans = command.spansPort && !extra.observeOnly ? buildSidecar({
        core,
        notify: (alert)=>{
            void notifier.send(alert)
        },
        record: eventLog ? eventLog.write : undefined,
        cancel: cancelTargets(command.cancelUrl || process.env.AGENT_GATE_CANCEL_URL || policy.cancel?.url, policy.cancel?.agents ?? {}, process.env.AGENT_GATE_CANCEL_TOKEN || undefined),
        token: process.env.AGENT_GATE_TOKEN || undefined
    }) : null
    const stop = async ()=>{
        extra.onStop?.()
        if(command.policy){
            fs.unwatchFile(command.policy)
        }
        await app.close()
        await spans?.app.close()
        await otlp?.close()
        notifier.stop()
        await eventLog?.close()
        process.exit(0)
    }
    process.on("SIGINT", ()=>void stop())
    process.on("SIGTERM", ()=>void stop())
    await app.listen({port: Number(command.port), host: command.host})
    if(spans){
        if(!loopback(command.host) && !process.env.AGENT_GATE_TOKEN){
            console.log("warning=>", `the spans port listens on ${command.host} without AGENT_GATE_TOKEN: anyone who can reach it can send spans that count against your agents' limits`)
        }
        await spans.app.listen({port: Number(command.spansPort), host: command.host})
        console.log("agent-gate spans=>", JSON.stringify({port: Number(command.spansPort), receives: "OTLP/HTTP JSON on /v1/traces", note: "span mode shares this proxy's state: a run stopped from spans is also refused here"}))
    }
    console.log("agent-gate listening=>", JSON.stringify({
        port: Number(command.port),
        host: command.host,
        upstream: new URL(upstream.url).origin,
        provider: upstream.provider,
        clients: profiles.map((profile)=>profile.name),
        policy: command.policy ?? "defaults",
        prices: prices.size,
        pricesFrom: resolved.source,
        unknownModels,
        record: command.record ?? null,
        notifiers: notifier.channels,
        callerToken: Boolean(process.env.AGENT_GATE_TOKEN),
        admin: Boolean(process.env.AGENT_GATE_ADMIN_TOKEN)
    }))
}
