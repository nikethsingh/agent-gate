import {createEmbeddingCache, judgeFalseDone, judgeGoalDrift, judgeSemanticLoop, type JudgeModel} from "./judges.ts"
import {viewFor, type JudgeView, type ResponseSummary} from "./content.ts"
import {missingFor} from "../core/detectors/budget.ts"
import type {DetectorName, PolicyDecision, PreCallEvent, Verdict} from "../core/events.ts"

export type JudgeSettings = {
    maxQueue: number
    semanticLoop: {enabled: boolean, similarity: number, repeats: number}
    goalDrift: {enabled: boolean, threshold: number, consecutive: number, every: number}
    falseDone: {enabled: boolean, requiredTools: Record<string, string[]>}
}

export type JudgeWorkerOptions = {
    settings: JudgeSettings
    model: JudgeModel
    decide: (verdict: Verdict)=>PolicyDecision | null
    onDecision: (decision: PolicyDecision, pre: PreCallEvent)=>void
    log?: (label: string, data: Record<string, unknown>)=>void
    now?: ()=>number
}

type Job = {name: string, run: ()=>Promise<void>}

const verdictFrom = (pre: PreCallEvent, detector: DetectorName, signal: string, level: "approaching" | "triggered", summary: string, evidence: Verdict["evidence"], ts: number): Verdict=>{
    const missing = missingFor("run", pre, false)
    return {
    detector,
    level,
    signal,
    scope: "run",
    key: pre.runKey,
    runKey: pre.runKey,
    sessionKey: pre.sessionKey,
    agent: pre.agent,
    stepId: pre.stepId,
    firstBadStep: null,
    ts,
    degraded: missing.length > 0,
    missing,
    summary,
    evidence: {...evidence, judged_by: "a model, out of band; capped at warn"}
    }
}

export const createJudgeWorker = (options: JudgeWorkerOptions)=>{
    const {settings, model} = options
    const now = options.now ?? Date.now
    const log = options.log ?? ((label: string, data: Record<string, unknown>)=>console.log(label, JSON.stringify(data)))
    const embed = createEmbeddingCache(model)
    const queue: Job[] = []
    const drift = new Map<string, {calls: number, low: number}>()
    const stats = {queued: 0, judged: 0, dropped: 0, failed: 0, verdicts: 0}
    let busy = false

    const emit = (verdict: Verdict, pre: PreCallEvent)=>{
        const decision = options.decide(verdict)
        if(decision){
            stats.verdicts++
            options.onDecision(decision, pre)
        }
    }

    const pump = async ()=>{
        if(busy){
            return
        }
        busy = true
        try{
            while(queue.length > 0){
                const job = queue.shift() as Job
                try{
                    await job.run()
                    stats.judged++
                }catch(error){
                    stats.failed++
                    log("judge failed=>", {job: job.name, error: error instanceof Error ? error.name : "error"})
                }
            }
        }finally{
            busy = false
        }
    }

    const enqueue = (job: Job)=>{
        if(queue.length >= settings.maxQueue){
            stats.dropped++
            return
        }
        queue.push(job)
        stats.queued++
        void pump()
    }

    const viewOnce = (dialect: string, body: Buffer)=>{
        let view: JudgeView | null | undefined
        return ()=>{
            if(view === undefined){
                view = viewFor(dialect, body)
            }
            return view
        }
    }

    const submitRequest = (pre: PreCallEvent, input: JudgeView | {dialect: string, body: Buffer})=>{
        const read = "body" in input ? viewOnce(input.dialect, input.body) : ()=>input as JudgeView
        const stepCount = "body" in input ? settings.semanticLoop.repeats : (input as JudgeView).steps.length
        if(settings.semanticLoop.enabled && stepCount >= settings.semanticLoop.repeats - 1){
            enqueue({name: "semantic_loop", run: async ()=>{
                const view = read()
                const result = view ? await judgeSemanticLoop(view, embed, settings.semanticLoop) : null
                if(result){
                    emit(verdictFrom(pre, "semantic_loop", "similar_steps", result.level, `the last ${result.repeats} tool calls say the same thing in different words (similarity ${result.similarity}), around ${result.tool}`, {similarity: result.similarity, repeats: result.repeats, threshold: settings.semanticLoop.similarity, tool: result.tool}, now()), pre)
                }
            }})
        }
        if(settings.goalDrift.enabled){
            const state = drift.get(pre.runKey) ?? {calls: 0, low: 0}
            state.calls++
            drift.delete(pre.runKey)
            drift.set(pre.runKey, state)
            while(drift.size > 10000){
                drift.delete(drift.keys().next().value as string)
            }
            if(state.calls % settings.goalDrift.every === 0){
                enqueue({name: "goal_drift", run: async ()=>{
                    const view = read()
                    const result = view ? await judgeGoalDrift(view, model) : null
                    if(!result){
                        return
                    }
                    state.low = result.onTask < settings.goalDrift.threshold ? state.low + 1 : 0
                    if(state.low >= settings.goalDrift.consecutive - 1 && state.low > 0){
                        emit(verdictFrom(pre, "goal_drift", "off_task", state.low >= settings.goalDrift.consecutive ? "triggered" : "approaching", `the recent steps look unrelated to the task (judged ${result.onTask} on task, ${state.low} time(s) in a row)`, {on_task: result.onTask, threshold: settings.goalDrift.threshold, low_judgments: state.low}, now()), pre)
                    }
                }})
            }
        }
    }

    const submitResponse = (pre: PreCallEvent, input: JudgeView | {dialect: string, body: Buffer}, summary: ResponseSummary)=>{
        const read = "body" in input ? viewOnce(input.dialect, input.body) : ()=>input as JudgeView
        if(!settings.falseDone.enabled){
            return
        }
        const required = settings.falseDone.requiredTools[pre.agent] ?? settings.falseDone.requiredTools["*"] ?? []
        if(required.length === 0 || summary.toolCalls){
            return
        }
        enqueue({name: "false_done", run: async ()=>{
            const view = read()
            const result = view ? await judgeFalseDone(view, summary, required, model) : null
            if(result){
                emit(verdictFrom(pre, "false_done", "unverified_completion", "triggered", `the agent says it is done but never called ${result.missing.join(", ")} in this turn`, {missing_tools: result.missing}, now()), pre)
            }
        }})
    }

    return {submitRequest, submitResponse, stats, idle: ()=>!busy && queue.length === 0}
}

export type JudgeWorker = ReturnType<typeof createJudgeWorker>
