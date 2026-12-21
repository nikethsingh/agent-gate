import type {Decision, PolicyDecision, PostCallEvent, PreCallEvent, RunSnapshot, Scope, Verdict} from "./events.ts"
import {actionFor, agentPolicy, isExempt, strongest, unshadowedAction, type Policy} from "./policy.ts"
import {judgeBudget} from "./detectors/budget.ts"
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
}

const scopes: Scope[] = ["run", "session", "agent"]
const runPrefixes = ["hdr:", "bag:", "trace:", "prof:"]

export const createCore = (options: CoreOptions)=>{
    const policy = options.policy
    const prices = options.prices ?? emptyPrices
    const runs = new Map<string, RunState>()
    const sessions = new Map<string, WindowState>()
    const agents = new Map<string, WindowState>()
    const denies = new Map<string, Deny>()
    const notified = new Map<string, number>()
    const runTtl = policy.run_ttl_s * 1000
    const denyTtl = policy.deny_ttl_s * 1000
    const cooldown = policy.cooldown_s * 1000
    const sessionMs = policy.caps.session.window_s * 1000
    const agentMs = (agent: string)=>agentPolicy(policy, agent).agentCaps.window_s * 1000
    let lastSweep = -Infinity

    const sweep = (ts: number)=>{
        if(ts - lastSweep < 1000){
            return
        }
        lastSweep = ts
        for(const [key, run] of runs){
            if(run.lastTs + runTtl < ts){
                runs.delete(key)
            }
        }
        for(const [key, window] of sessions){
            if(window.lastTs + sessionMs < ts){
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
            if(at + cooldown < ts){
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

    const activeDeny = (event: PreCallEvent)=>{
        const keys = [`run:${event.runKey}`, event.sessionKey ? `session:${event.sessionKey}` : null, `agent:${event.agent}`]
        for(const key of keys){
            if(!key){
                continue
            }
            const deny = denies.get(key)
            if(!deny || deny.expiresAt < event.ts){
                continue
            }
            if(isExempt(policy, {agent: event.agent, runKey: event.runKey, detector: deny.verdict.detector})){
                continue
            }
            if(deny.scope === "run"){
                deny.expiresAt = Math.max(deny.expiresAt, event.ts + denyTtl)
            }
            return deny
        }
        return null
    }

    const shouldNotify = (verdict: Verdict, ts: number)=>{
        const key = [verdict.detector, verdict.signal, verdict.level, verdict.scope, verdict.key].join("|")
        const last = notified.get(key)
        if(last !== undefined && ts - last < cooldown){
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

    const check = (event: PreCallEvent): Decision=>{
        sweep(event.ts)
        const deny = activeDeny(event)
        if(deny){
            return {action: "stop", refusal: deny.verdict, decisions: []}
        }
        const run = runs.get(event.runKey) ?? newRun(event.runKey, event.ts)
        const rules = agentPolicy(policy, event.agent)
        const sessionTotals = event.sessionKey ? windowTotals(sessions.get(event.sessionKey), event.ts, sessionMs) : null
        const agentTotals = windowTotals(agents.get(event.agent), event.ts, rules.agentCaps.window_s * 1000)
        const verdicts = [
            ...judgeBudget({event, run, session: sessionTotals, agent: agentTotals, policy: rules, ratio: policy.caps.approaching_ratio}),
            ...judgeExactLoop({event, run, thresholds: rules.exactLoop})
        ]
        const decisions: PolicyDecision[] = verdicts.map((verdict)=>{
            const action = actionFor(policy, verdict)
            const shadowed = policy.shadow && unshadowedAction(policy, verdict) === "stop"
            return {verdict, action, shadowed, notify: action === "stop" ? true : shouldNotify(verdict, event.ts), agentName: rules.name, run: snapshot(run, event.ts)}
        })
        const action = strongest(decisions.map((decision)=>decision.action)) ?? "allow"
        run.lastTs = Math.max(run.lastTs, event.ts)
        keepRun(run)
        if(action === "stop"){
            const stops = decisions.filter((decision)=>decision.action === "stop")
            for(const decision of stops){
                const {scope, key} = decision.verdict
                denies.set(`${scope}:${key}`, {scope, key, verdict: decision.verdict, since: event.ts, expiresAt: event.ts + denyTtl})
            }
            evictOldest(denies, policy.limits.max_runs)
            return {action, refusal: (stops[0] as PolicyDecision).verdict, decisions}
        }
        run.modelCalls++
        run.toolCalls = Math.max(run.toolCalls, event.toolSteps?.length ?? 0)
        if(event.sessionKey){
            addToWindow(windowFor(sessions, event.sessionKey, event.ts, policy.limits.max_sessions), event.ts, sessionMs, {calls: 1, spend: 0})
        }
        addToWindow(windowFor(agents, event.agent, event.ts, policy.limits.max_agents), event.ts, rules.agentCaps.window_s * 1000, {calls: 1, spend: 0})
        return {action, refusal: null, decisions}
    }

    const report = (event: PostCallEvent)=>{
        sweep(event.ts)
        const run = runs.get(event.runKey) ?? newRun(event.runKey, event.ts)
        run.lastTs = Math.max(run.lastTs, event.ts)
        const price = prices.price(event.model)
        let cost = 0
        let unmeasured: "no_usage" | "no_price" | null = null
        const inputTokens = event.usage ? Math.max(0, event.usage.inputTokens - Math.min(event.usage.inputTokens, event.usage.cachedInputTokens ?? 0)) : 0
        const outputTokens = event.usage?.outputTokens ?? 0
        if(event.usage){
            run.inputTokens += event.usage.inputTokens
            run.cachedInputTokens += event.usage.inputTokens - inputTokens
            run.outputTokens += event.usage.outputTokens
            run.lastInputTokens = inputTokens
            run.lastOutputTokens = outputTokens
        }else if(event.ok){
            run.callsWithoutUsage++
        }
        if(event.usage && price){
            cost = costOf(event.usage, price)
            run.spendUsd += cost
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
        }
        keepRun(run)
        if(cost > 0 || inputTokens > 0 || outputTokens > 0){
            const add = {calls: 0, spend: cost, inputTokens, outputTokens}
            if(event.sessionKey){
                addToWindow(windowFor(sessions, event.sessionKey, event.ts, policy.limits.max_sessions), event.ts, sessionMs, add)
            }
            addToWindow(windowFor(agents, event.agent, event.ts, policy.limits.max_agents), event.ts, agentMs(event.agent), add)
        }
        return {costUsd: cost, priced: Boolean(event.usage && price), unmeasured}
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
        return [...denies.values()].map((deny)=>({scope: deny.scope, key: deny.key, detector: deny.verdict.detector, signal: deny.verdict.signal, summary: deny.verdict.summary, since: deny.since, expiresAt: deny.expiresAt}))
    }

    const runSnapshot = (runKey: string, ts: number)=>{
        const run = runs.get(runKey)
        return run ? snapshot(run, ts) : null
    }

    const stats = ()=>{
        return {runs: runs.size, sessions: sessions.size, agents: agents.size, denied: denies.size}
    }

    return {check, report, clear, denied, runSnapshot, stats}
}

export type Core = ReturnType<typeof createCore>
