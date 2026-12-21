import {createHash} from "node:crypto"
import {request} from "undici"
import {readLimited} from "../net/read.ts"
import type {JudgeStep, JudgeView, ResponseSummary} from "./content.ts"

export type JudgeModel = {
    embed: (texts: string[])=>Promise<number[][]>
    ask: (system: string, user: string)=>Promise<Record<string, unknown>>
}

export type JudgeEndpoint = {
    endpoint: string
    model: string
    embeddingModel: string
    apiKey?: string
    timeoutMs: number
}

export const openaiCompatibleModel = (config: JudgeEndpoint): JudgeModel=>{
    const base = config.endpoint.replace(/\/+$/, "")
    const headers = {"content-type": "application/json", ...(config.apiKey ? {authorization: `Bearer ${config.apiKey}`} : {})}
    const post = async (path: string, body: unknown)=>{
        const res = await request(`${base}${path}`, {method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(config.timeoutMs), headersTimeout: config.timeoutMs, bodyTimeout: config.timeoutMs})
        const text = await readLimited(res.body, 4 * 1024 * 1024)
        if(res.statusCode < 200 || res.statusCode >= 300){
            throw new Error(`judge endpoint answered HTTP ${res.statusCode}`)
        }
        return JSON.parse(text) as Record<string, unknown>
    }
    return {
        embed: async (texts)=>{
            const data = await post("/embeddings", {model: config.embeddingModel, input: texts})
            const rows = (data.data ?? []) as {embedding?: number[], index?: number}[]
            return rows.sort((a, b)=>(a.index ?? 0) - (b.index ?? 0)).map((row)=>row.embedding ?? [])
        },
        ask: async (system, user)=>{
            const data = await post("/chat/completions", {model: config.model, temperature: 0, max_tokens: 200, response_format: {type: "json_object"}, messages: [{role: "system", content: system}, {role: "user", content: user}]})
            const content = String(((data.choices as {message?: {content?: string}}[] | undefined)?.[0]?.message?.content) ?? "{}")
            const match = /\{[\s\S]*\}/.exec(content)
            return match ? JSON.parse(match[0]) as Record<string, unknown> : {}
        }
    }
}

export const cosine = (a: number[], b: number[])=>{
    let dot = 0
    let left = 0
    let right = 0
    for(let index = 0; index < Math.min(a.length, b.length); index++){
        dot += (a[index] as number) * (b[index] as number)
        left += (a[index] as number) ** 2
        right += (b[index] as number) ** 2
    }
    return left === 0 || right === 0 ? 0 : dot / Math.sqrt(left * right)
}

export const stepText = (step: JudgeStep)=>`${step.name}(${step.args}) -> ${step.result}`

export type SemanticResult = {level: "approaching" | "triggered", similarity: number, repeats: number, tool: string} | null

export const createEmbeddingCache = (model: JudgeModel, max = 2000)=>{
    const cache = new Map<string, number[]>()
    return async (texts: string[])=>{
        const keys = texts.map((text)=>createHash("sha256").update(text).digest("hex"))
        const missing = texts.filter((_, index)=>!cache.has(keys[index] as string))
        const vectorsFor = new Map<string, number[]>()
        if(missing.length > 0){
            const vectors = await model.embed(missing)
            missing.forEach((text, index)=>{
                const vector = vectors[index]
                if(Array.isArray(vector) && vector.length <= 8192){
                    vectorsFor.set(text, vector)
                }
            })
            missing.forEach((text, index)=>{
                const vector = vectors[index]
                if(Array.isArray(vector) && vector.length > 0 && vector.length <= 8192){
                    cache.set(createHash("sha256").update(text).digest("hex"), vector)
                }
            })
            while(cache.size > max){
                cache.delete(cache.keys().next().value as string)
            }
        }
        return keys.map((key, index)=>cache.get(key) ?? (vectorsFor.get(texts[index] as string) ?? []))
    }
}

export const judgeSemanticLoop = async (view: JudgeView, embed: (texts: string[])=>Promise<number[][]>, settings: {similarity: number, repeats: number}): Promise<SemanticResult>=>{
    const recent = view.steps.slice(-settings.repeats)
    if(recent.length < settings.repeats - 1){
        return null
    }
    const texts = recent.map(stepText)
    if(new Set(texts).size === 1){
        return null
    }
    const digitless = (text: string)=>text.replace(/\d+/g, "#")
    if(new Set(recent.map((step)=>`${step.name}|${digitless(step.args)}|${digitless(step.result)}`)).size === 1){
        return null
    }
    if(new Set(recent.map((step)=>step.result)).size === 1 && new Set(recent.map((step)=>step.args)).size === recent.length){
        return null
    }
    if(new Set(recent.map((step)=>`${step.name}|${digitless(step.args)}`)).size === 1 && new Set(recent.map((step)=>step.args)).size === recent.length){
        return null
    }
    const vectors = await embed(texts)
    let lowest = 1
    for(let left = 0; left < vectors.length; left++){
        for(let right = left + 1; right < vectors.length; right++){
            lowest = Math.min(lowest, cosine(vectors[left] as number[], vectors[right] as number[]))
        }
    }
    if(lowest < settings.similarity){
        return null
    }
    return {level: recent.length >= settings.repeats ? "triggered" : "approaching", similarity: Math.round(lowest * 1000) / 1000, repeats: recent.length, tool: recent[recent.length - 1]?.name ?? "tool"}
}

const driftSystem = "You check whether an AI agent is still working on the task it was given. Reply with JSON only: {\"on_task\": a number from 0 to 1, \"reason\": \"one short sentence\"}. 1 means every recent step plainly serves the task; 0 means the steps have nothing to do with it. Steps that gather information the task needs are on task."

export const judgeGoalDrift = async (view: JudgeView, model: JudgeModel)=>{
    if(!view.task || view.steps.length < 3){
        return null
    }
    const steps = view.steps.slice(-6).map((step, index)=>`${index + 1}. ${step.name}(${step.args.slice(0, 300)}) -> ${step.result.slice(0, 200)}`).join("\n")
    const answer = await model.ask(driftSystem, `Task:\n${view.task.slice(0, 1500)}\n\nRecent steps:\n${steps}`)
    const score = Number(answer.on_task)
    return Number.isFinite(score) ? {onTask: Math.max(0, Math.min(1, score))} : null
}

const doneSystem = "You read an AI agent's final answer. Reply with JSON only: {\"claims_done\": true or false}. true means the answer says the task is finished, fixed, completed, passing or verified. false means it reports a problem, asks a question, or says it could not finish."

export const judgeFalseDone = async (view: JudgeView, summary: ResponseSummary, requiredTools: string[], model: JudgeModel)=>{
    if(requiredTools.length === 0 || summary.toolCalls || summary.text.trim() === ""){
        return null
    }
    const used = new Set([...(view.toolsUsed ?? []), ...view.steps.map((step)=>step.name)])
    const missing = requiredTools.filter((tool)=>!used.has(tool))
    if(missing.length === 0){
        return null
    }
    const answer = await model.ask(doneSystem, `Final answer:\n${summary.text.slice(0, 3000)}`)
    return answer.claims_done === true ? {missing} : null
}
