export type FingerprintStat = {
    okCount: number
    stepIds: string[]
}

export type RunState = {
    key: string
    firstTs: number
    lastTs: number
    modelCalls: number
    toolCalls: number
    inputTokens: number
    outputTokens: number
    spendUsd: number
    unpricedCalls: number
    fingerprints: Map<string, FingerprintStat>
}

export type Bucket = {
    start: number
    calls: number
    spend: number
}

export type WindowState = {
    key: string
    lastTs: number
    buckets: Bucket[]
}

export type WindowTotals = {
    calls: number
    spend: number
}

export const newRun = (key: string, ts: number): RunState=>{
    return {key, firstTs: ts, lastTs: ts, modelCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, spendUsd: 0, unpricedCalls: 0, fingerprints: new Map()}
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
        return {calls: 0, spend: 0}
    }
    pruneWindow(window, ts, windowMs)
    return window.buckets.reduce((sum, bucket)=>({calls: sum.calls + bucket.calls, spend: sum.spend + bucket.spend}), {calls: 0, spend: 0})
}

export const addToWindow = (window: WindowState, ts: number, windowMs: number, calls: number, spend: number)=>{
    const size = bucketSize(windowMs)
    const start = Math.floor(ts / size) * size
    pruneWindow(window, ts, windowMs)
    const last = window.buckets[window.buckets.length - 1]
    if(last && last.start === start){
        last.calls += calls
        last.spend += spend
    }else{
        window.buckets.push({start, calls, spend})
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
