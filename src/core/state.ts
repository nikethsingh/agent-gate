export type FingerprintStat = {
    okCount: number
    stepIds: string[]
}

export type RunState = {
    key: string
    agent: string
    firstTs: number
    lastTs: number
    modelCalls: number
    toolCalls: number
    inputTokens: number
    cachedInputTokens: number
    outputTokens: number
    lastInputTokens: number
    lastOutputTokens: number
    callsWithoutUsage: number
    spendUsd: number
    unpricedCalls: number
    fallbackPricedCalls: number
    fingerprints: Map<string, FingerprintStat>
    reservedInputTokens: number
    estimatedInputTokens: number
    streaks: Map<string, Streak>
    lastContextTokens: number
    failureStatus: number | null
    failureStreak: number
    overBudgetSteps: number
    overBudgetGuessed: boolean
    lastCallHadUsage: boolean
    lastStepUsd: number
    lastStepTokens: number
}

export type Streak = {
    fingerprint: string
    okCount: number
    stepIds: string[]
}

export type Bucket = {
    start: number
    calls: number
    spend: number
    inputTokens: number
    outputTokens: number
    fallbackCalls: number
}

export type WindowState = {
    key: string
    lastTs: number
    buckets: Bucket[]
}

export type WindowTotals = {
    calls: number
    spend: number
    inputTokens: number
    outputTokens: number
    fallbackCalls: number
}

export type WindowAdd = {
    calls: number
    spend: number
    inputTokens?: number
    outputTokens?: number
    fallbackCalls?: number
}

const emptyTotals = (): WindowTotals=>({calls: 0, spend: 0, inputTokens: 0, outputTokens: 0, fallbackCalls: 0})

export const newRun = (key: string, ts: number, agent = "unknown"): RunState=>{
    return {key, agent, firstTs: ts, lastTs: ts, modelCalls: 0, toolCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, lastInputTokens: 0, lastOutputTokens: 0, callsWithoutUsage: 0, spendUsd: 0, unpricedCalls: 0, fallbackPricedCalls: 0, fingerprints: new Map(), reservedInputTokens: 0, estimatedInputTokens: 0, streaks: new Map(), lastContextTokens: 0, failureStatus: null, failureStreak: 0, overBudgetSteps: 0, overBudgetGuessed: false, lastCallHadUsage: false, lastStepUsd: 0, lastStepTokens: 0}
}

export const newWindow = (key: string, ts: number): WindowState=>{
    return {key, lastTs: ts, buckets: []}
}

const bucketSize = (windowMs: number)=>Math.max(1000, Math.floor(windowMs / 60))

export const pruneWindow = (window: WindowState, ts: number, windowMs: number)=>{
    const size = bucketSize(windowMs)
    window.buckets = window.buckets.filter((bucket)=>bucket.start + size > ts - windowMs)
}

export const windowTotals = (window: WindowState | undefined, ts: number, windowMs: number): WindowTotals=>{
    if(!window){
        return emptyTotals()
    }
    pruneWindow(window, ts, windowMs)
    return window.buckets.reduce((sum, bucket)=>({calls: sum.calls + bucket.calls, spend: sum.spend + bucket.spend, inputTokens: sum.inputTokens + bucket.inputTokens, outputTokens: sum.outputTokens + bucket.outputTokens, fallbackCalls: sum.fallbackCalls + bucket.fallbackCalls}), emptyTotals())
}

export const addToWindow = (window: WindowState, ts: number, windowMs: number, add: WindowAdd)=>{
    const inputTokens = add.inputTokens ?? 0
    const outputTokens = add.outputTokens ?? 0
    const size = bucketSize(windowMs)
    const start = Math.floor(ts / size) * size
    pruneWindow(window, ts, windowMs)
    const last = window.buckets[window.buckets.length - 1]
    if(last && last.start === start){
        last.calls += add.calls
        last.spend += add.spend
        last.inputTokens += inputTokens
        last.outputTokens += outputTokens
        last.fallbackCalls += add.fallbackCalls ?? 0
    }else{
        window.buckets.push({start, calls: add.calls, spend: add.spend, inputTokens, outputTokens, fallbackCalls: add.fallbackCalls ?? 0})
    }
    window.lastTs = Math.max(window.lastTs, ts)
}

export const touch = <T>(map: Map<string, T>, key: string, value: T)=>{
    map.delete(key)
    map.set(key, value)
}

export const evictOldest = <T>(map: Map<string, T>, max: number)=>{
    while(map.size > max){
        const oldest = map.keys().next()
        if(oldest.done){
            return
        }
        map.delete(oldest.value)
    }
}
