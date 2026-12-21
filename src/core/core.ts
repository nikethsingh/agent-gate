import type {Decision, PolicyDecision, PostCallEvent, PreCallEvent, RunSnapshot, Scope, Verdict} from "./events.ts"
import {actionFor, agentPolicy, isExempt, strongest, unshadowedAction, type Policy} from "./policy.ts"
import {judgeBudget, judgeCall, judgeCallDuration} from "./detectors/budget.ts"
import {judgeExactLoop} from "./detectors/exact-loop.ts"
import {costOf, emptyPrices, type PriceIndex} from "./prices.ts"
import {addToWindow, evictOldest, newRun, newWindow, touch, windowTotals, type RunState, type WindowState} from "./state.ts"

export type Deny = {
    scope: Scope
    key: string
    verdict: Verdict
    since: number
    expiresAt: number
}

export type CoreOptions = {
    policy: Policy
    prices?: PriceIndex
    unknownModels?: "highest" | "zero"
}

const scopes: Scope[] = ["run", "session", "agent"]
const runPrefixes = ["hdr:", "bag:", "trace:", "prof:", "lin:"]
const explicitSources = new Set(["header", "baggage", "profile"])
const singleRunAlert = 20

export const createCore = (options: CoreOptions)=>{
    let policy = options.policy
    const prices = options.prices ?? emptyPrices
    const runs = new Map<string, RunState>()
    const sessions = new Map<string, WindowState>()
    const agents = new Map<string, WindowState>()
    const denies = new Map<string, Deny>()
    const notified = new Map<string, number>()
    const lineage = new Map<string, string>()
    const singles = new Map<string, number>()
    const runTtl = ()=>policy.run_ttl_s * 1000
    const denyTtl = ()=>policy.deny_ttl_s * 1000
    const cooldown = ()=>policy.cooldown_s * 1000
    const sessionMs = ()=>policy.caps.session.window_s * 1000
    const agentMs = (agent: string)=>agentPolicy(policy, agent).agentCaps.window_s * 1000
    let lastSweep = -Infinity

    const sweep = (ts: number)=>{
        if(ts - lastSweep < 1000){
            return
        }
        lastSweep = ts
        for(const [key, run] of runs){
            if(run.lastTs + runTtl() < ts){
                runs.delete(key)
            }
        }
        for(const [key, window] of sessions){
            if(window.lastTs + sessionMs() < ts){
                sessions.delete(key)
            }
        }
        for(const [key, window] of agents){
            if(window.lastTs + agentMs(key) < ts){
                agents.delete(key)
            }
        }
        for(const [key, deny] of denies){
            if(deny.expiresAt < ts){
                denies.delete(key)
            }
        }
        for(const [key, at] of notified){
            if(at + cooldown() < ts){
                notified.delete(key)
            }
        }
    }

    const snapshot = (run: RunState, ts: number): RunSnapshot=>{
        return {
            modelCalls: run.modelCalls,
            inputTokens: run.inputTokens,
            outputTokens: run.outputTokens,
            spendUsd: run.spendUsd,
            unpricedCalls: run.unpricedCalls,
            durationS: Math.max(0, (ts - run.firstTs) / 1000)
        }
    }

    const linkLineage = (event: PreCallEvent): PreCallEvent=>{
        const prefixes = event.lineage ?? []
        if(prefixes.length === 0 || explicitSources.has(event.runKeySource)){
            return event
        }
        if(event.runKeySource === "traceparent" && runs.has(event.runKey)){
            return event
        }
        for(let index = prefixes.length - 1; index >= 0; index--){
            const prefix = prefixes[index] as string
            const found = lineage.get(prefix)
            if(found === undefined || !runs.has(found)){
                continue
            }
            const weak = found.startsWith("prefix:") || found.startsWith("user:")
            const runKey = weak ? `lin:${prefix}` : found
            if(runKey === event.runKey){
                return event
            }
            return {...event, runKey, runKeySource: "lineage"}
        }
        return event
    }

    const remember = (event: PreCallEvent)=>{
        const last = event.lineage?.[event.lineage.length - 1]
        if(last === undefined || explicitSources.has(event.runKeySource)){
            return
        }
        touch(lineage, last, event.runKey)
        evictOldest(lineage, policy.limits.max_runs)
    }

    const activeDeny = (event: PreCallEvent)=>{
        const keys = [`run:${event.runKey}`, event.sessionKey ? `session:${event.sessionKey}` : null, `agent:${event.agent}`]
        for(const key of keys){
            if(!key){
                continue
            }
            const found = denies.get(key)
            if(!found || found.expiresAt < event.ts){
                continue
            }
            if(isExempt(policy, {agent: event.agent, runKey: event.runKey, detector: found.verdict.detector})){
                continue
            }
            if(found.scope === "run"){
                found.expiresAt = Math.max(found.expiresAt, event.ts + denyTtl())
            }
            return found
        }
        return null
    }

    const shouldNotify = (verdict: Verdict, ts: number)=>{
        const key = [verdict.detector, verdict.signal, verdict.level, verdict.scope, verdict.key].join("|")
        const last = notified.get(key)
        if(last !== undefined && ts - last < cooldown()){
            return false
        }
        touch(notified, key, ts)
        evictOldest(notified, policy.limits.max_runs)
        return true
    }

    const windowFor = (map: Map<string, WindowState>, key: string, ts: number, max: number)=>{
        const window = map.get(key) ?? newWindow(key, ts)
        touch(map, key, window)
        evictOldest(map, max)
        return window
    }

    const keepRun = (run: RunState)=>{
        touch(runs, run.key, run)
        evictOldest(runs, policy.limits.max_runs)
    }

    const runFor = (event: PreCallEvent, idleTimeoutS: number | undefined)=>{
        const existing = runs.get(event.runKey)
        if(existing && idleTimeoutS !== undefined && event.ts - existing.lastTs > idleTimeoutS * 1000){
            return newRun(event.runKey, event.ts)
        }
        return existing ?? newRun(event.runKey, event.ts)
    }

    const decide = (verdict: Verdict, ts: number, agentName: string, run: RunState): PolicyDecision=>{
        const action = actionFor(policy, verdict)
        const shadowed = policy.shadow && unshadowedAction(policy, verdict) === "stop"
        return {verdict, action, shadowed, notify: action === "stop" ? true : shouldNotify(verdict, ts), agentName, run: snapshot(run, ts)}
    }

    const deny = (decisions: PolicyDecision[], ts: number)=>{
        const stops = decisions.filter((decision)=>decision.action === "stop")
        for(const decision of stops){
            const {scope, key} = decision.verdict
            denies.set(`${scope}:${key}`, {scope, key, verdict: decision.verdict, since: ts, expiresAt: ts + denyTtl()})
        }
        evictOldest(denies, policy.limits.max_runs)
        return stops
    }

    const noteSingles = (event: PreCallEvent, run: RunState)=>{
        if(event.runKeySource !== "traceparent"){
            return null
        }
        if(run.modelCalls > 1){
            if(singles.has(event.agent)){
                singles.set(event.agent, 0)
            }
            return null
        }
        const count = (singles.get(event.agent) ?? 0) + 1
        touch(singles, event.agent, count)
        evictOldest(singles, policy.limits.max_agents)
        if(count < singleRunAlert){
            return null
        }
        const key = `identity|${event.agent}`
        const last = notified.get(key)
        if(last !== undefined && event.ts - last < cooldown()){
            return null
        }
        touch(notified, key, event.ts)
        evictOldest(notified, policy.limits.max_runs)
        return {agent: event.agent, singleCallRuns: count, ts: event.ts}
    }

    const check = (incoming: PreCallEvent): Decision=>{
        sweep(incoming.ts)
        const event = linkLineage(incoming)
        const denied = activeDeny(event)
        if(denied){
            return {action: "stop", refusal: denied.verdict, decisions: [], event}
        }
        const rules = agentPolicy(policy, event.agent)
        const run = runFor(event, rules.runCaps.idle_timeout_s)
        const sessionTotals = event.sessionKey ? windowTotals(sessions.get(event.sessionKey), event.ts, sessionMs()) : null
        const agentTotals = windowTotals(agents.get(event.agent), event.ts, rules.agentCaps.window_s * 1000)
        const verdicts = [
            ...judgeCall({event, run, policy: rules}),
            ...judgeBudget({event, run, session: sessionTotals, agent: agentTotals, policy: rules, ratio: policy.caps.approaching_ratio}),
            ...judgeExactLoop({event, run, thresholds: rules.exactLoop})
        ]
        const decisions = verdicts.map((verdict)=>decide(verdict, event.ts, rules.name, run))
        const action = strongest(decisions.map((decision)=>decision.action)) ?? "allow"
        run.lastTs = Math.max(run.lastTs, event.ts)
        keepRun(run)
        if(action === "stop"){
            const stops = deny(decisions, event.ts)
            return {action, refusal: (stops[0] as PolicyDecision).verdict, decisions, event}
        }
        run.modelCalls++
        run.toolCalls = Math.max(run.toolCalls, event.toolSteps?.length ?? 0)
        if(event.sessionKey){
            addToWindow(windowFor(sessions, event.sessionKey, event.ts, policy.limits.max_sessions), event.ts, sessionMs(), {calls: 1, spend: 0})
        }
        addToWindow(windowFor(agents, event.agent, event.ts, policy.limits.max_agents), event.ts, rules.agentCaps.window_s * 1000, {calls: 1, spend: 0})
        remember(event)
        const hint = noteSingles(event, run)
        run.reservedInputTokens += event.estimatedInputTokens ?? 0
        return hint ? {action, refusal: null, decisions, event, hint} : {action, refusal: null, decisions, event}
    }

    const report = (event: PostCallEvent)=>{
        sweep(event.ts)
        const run = runs.get(event.runKey) ?? newRun(event.runKey, event.ts)
        run.lastTs = Math.max(run.lastTs, event.ts)
        run.reservedInputTokens = Math.max(0, run.reservedInputTokens - (event.estimatedInputTokens ?? 0))
        const known = prices.price(event.model)
        const fallback = !known && options.unknownModels === "highest" ? prices.highest : null
        const price = known ?? fallback
        let cost = 0
        let unmeasured: "no_usage" | "no_price" | null = null
        let inputTokens = event.usage ? Math.max(0, event.usage.inputTokens - Math.min(event.usage.inputTokens, event.usage.cachedInputTokens ?? 0)) : 0
        const outputTokens = event.usage?.outputTokens ?? 0
        if(event.usage){
            run.inputTokens += event.usage.inputTokens
            run.cachedInputTokens += event.usage.inputTokens - inputTokens
            run.outputTokens += event.usage.outputTokens
            run.lastInputTokens = inputTokens
            run.lastOutputTokens = outputTokens
        }else if(event.ok){
            run.callsWithoutUsage++
            if(event.estimatedInputTokens !== undefined){
                inputTokens = event.estimatedInputTokens
                run.estimatedInputTokens += inputTokens
                run.lastInputTokens = inputTokens
                run.lastOutputTokens = 0
            }
        }
        if(event.usage && price){
            cost = costOf(event.usage, price)
            run.spendUsd += cost
            if(fallback){
                run.fallbackPricedCalls++
            }
        }else if(event.ok){
            unmeasured = event.usage ? "no_price" : "no_usage"
            run.unpricedCalls++
        }
        if(event.ok && event.fingerprint){
            const stat = run.fingerprints.get(event.fingerprint) ?? {okCount: 0, stepIds: []}
            stat.okCount++
            if(stat.stepIds.length < 5){
                stat.stepIds.push(event.stepId)
            }
            touch(run.fingerprints, event.fingerprint, stat)
            evictOldest(run.fingerprints, policy.limits.max_fingerprints_per_run)
            const streak = run.streaks.get(event.agent)
            if(streak && streak.fingerprint === event.fingerprint){
                streak.okCount++
                if(streak.stepIds.length < 5){
                    streak.stepIds.push(event.stepId)
                }
            }else{
                touch(run.streaks, event.agent, {fingerprint: event.fingerprint, okCount: 1, stepIds: [event.stepId]})
                evictOldest(run.streaks, 64)
            }
        }
        keepRun(run)
        if(cost > 0 || inputTokens > 0 || outputTokens > 0){
            const add = {calls: 0, spend: cost, inputTokens, outputTokens, fallbackCalls: fallback && event.usage ? 1 : 0}
            if(event.sessionKey){
                addToWindow(windowFor(sessions, event.sessionKey, event.ts, policy.limits.max_sessions), event.ts, sessionMs(), add)
            }
            addToWindow(windowFor(agents, event.agent, event.ts, policy.limits.max_agents), event.ts, agentMs(event.agent), add)
        }
        return {costUsd: cost, priced: Boolean(event.usage && price), unmeasured, fallbackPrice: Boolean(event.usage && fallback)}
    }

    const callLimitMs = (event: PreCallEvent)=>{
        const limit = agentPolicy(policy, event.agent).callCaps.max_duration_s
        return limit === undefined ? null : limit * 1000
    }

    const overtime = (event: PreCallEvent, ts: number): Decision=>{
        const rules = agentPolicy(policy, event.agent)
        const run = runs.get(event.runKey) ?? newRun(event.runKey, event.ts)
        const verdict = judgeCallDuration({event, policy: rules, ts})
        if(!verdict){
            return {action: "allow", refusal: null, decisions: [], event}
        }
        const decision = decide(verdict, ts, rules.name, run)
        if(decision.action === "stop"){
            deny([decision], ts)
            return {action: "stop", refusal: verdict, decisions: [decision], event}
        }
        return {action: decision.action, refusal: null, decisions: [decision], event}
    }

    const clear = (key: string)=>{
        const trimmed = key.trim()
        const targets = scopes.some((scope)=>trimmed.startsWith(`${scope}:`)) ? [trimmed] : scopes.flatMap((scope)=>[`${scope}:${trimmed}`, ...runPrefixes.map((prefix)=>`${scope}:${prefix}${trimmed}`)])
        const cleared: string[] = []
        for(const target of targets){
            if(denies.delete(target)){
                cleared.push(target)
            }
        }
        return cleared
    }

    const denied = ()=>{
        return [...denies.values()].map((item)=>({scope: item.scope, key: item.key, detector: item.verdict.detector, signal: item.verdict.signal, summary: item.verdict.summary, since: item.since, expiresAt: item.expiresAt}))
    }

    const runSnapshot = (runKey: string, ts: number)=>{
        const run = runs.get(runKey)
        return run ? snapshot(run, ts) : null
    }

    const stats = ()=>{
        return {runs: runs.size, sessions: sessions.size, agents: agents.size, denied: denies.size, lineage: lineage.size}
    }

    const setPolicy = (next: Policy)=>{
        policy = next
        lastSweep = -Infinity
    }

    const currentPolicy = ()=>policy

    return {check, report, overtime, callLimitMs, clear, denied, runSnapshot, stats, setPolicy, currentPolicy}
}

export type Core = ReturnType<typeof createCore>
