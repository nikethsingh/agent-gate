import type {Usage} from "./events.ts"

export type Price = {
    input: number
    output: number
    cachedInput: number | null
    cacheWriteInput: number | null
}

export type PriceIndex = {
    size: number
    price: (model: string | null)=>Price | null
    highest: Price | null
}

export const emptyPrices: PriceIndex = {size: 0, price: ()=>null, highest: null}

export const firstPartyProviders = ["openai", "anthropic", "gemini", "vertex_ai-language-models", "xai", "mistral", "deepseek"]

const priceModes = new Set(["chat", "responses", "completion"])

export const slimPrices = (table: unknown)=>{
    const out: Record<string, Record<string, number | string>> = {}
    if(table === null || typeof table !== "object"){
        return out
    }
    for(const [name, entry] of Object.entries(table as Record<string, unknown>)){
        if(name === "sample_spec" || entry === null || typeof entry !== "object"){
            continue
        }
        const record = entry as Record<string, unknown>
        if(typeof record.input_cost_per_token !== "number" || typeof record.output_cost_per_token !== "number"){
            continue
        }
        if(typeof record.mode === "string" && !priceModes.has(record.mode)){
            continue
        }
        const slim: Record<string, number | string> = {input_cost_per_token: record.input_cost_per_token, output_cost_per_token: record.output_cost_per_token}
        if(typeof record.cache_read_input_token_cost === "number"){
            slim.cache_read_input_token_cost = record.cache_read_input_token_cost
        }
        if(typeof record.cache_creation_input_token_cost === "number"){
            slim.cache_creation_input_token_cost = record.cache_creation_input_token_cost
        }
        if(typeof record.litellm_provider === "string"){
            slim.litellm_provider = record.litellm_provider
        }
        out[name] = slim
    }
    return out
}

const readPrice = (entry: unknown): Price | null=>{
    if(entry === null || typeof entry !== "object"){
        return null
    }
    const record = entry as Record<string, unknown>
    const input = record.input_cost_per_token
    const output = record.output_cost_per_token
    const cached = record.cache_read_input_token_cost
    const written = record.cache_creation_input_token_cost
    const valid = (value: unknown): value is number=>typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 1
    if(!valid(input) || !valid(output)){
        return null
    }
    return {input, output, cachedInput: valid(cached) ? cached : null, cacheWriteInput: valid(written) ? written : null}
}

const withoutTag = (model: string)=>model.replace(/:[^/:]+$/, "")
const afterSlash = (model: string)=>model.slice(model.lastIndexOf("/") + 1)

export const costOf = (usage: Usage, price: Price)=>{
    const cached = Math.min(Math.max(usage.cachedInputTokens ?? 0, 0), usage.inputTokens)
    const written = Math.min(Math.max(usage.cacheWriteInputTokens ?? 0, 0), usage.inputTokens - cached)
    const fresh = usage.inputTokens - cached - written
    return fresh * price.input + cached * (price.cachedInput ?? price.input) + written * (price.cacheWriteInput ?? price.input) + usage.outputTokens * price.output
}

export const buildPriceIndex = (table: unknown): PriceIndex=>{
    if(table === null || typeof table !== "object"){
        return emptyPrices
    }
    const exact = new Map<string, Price>()
    const bySuffix = new Map<string, Price>()
    let highest: Price | null = null
    for(const [name, entry] of Object.entries(table as Record<string, unknown>)){
        if(name === "sample_spec"){
            continue
        }
        const price = readPrice(entry)
        if(!price){
            continue
        }
        exact.set(name, price)
        const provider = (entry as {litellm_provider?: unknown}).litellm_provider
        if(typeof provider === "string" && firstPartyProviders.includes(provider) && (!highest || price.input + price.output > highest.input + highest.output)){
            highest = price
        }
        const suffix = afterSlash(name)
        if(!bySuffix.has(suffix)){
            bySuffix.set(suffix, price)
        }
    }
    const price = (model: string | null)=>{
        if(!model){
            return null
        }
        const candidates = [model, afterSlash(model), withoutTag(model), withoutTag(afterSlash(model))]
        for(const candidate of candidates){
            const found = exact.get(candidate) ?? bySuffix.get(candidate)
            if(found){
                return found
            }
        }
        return null
    }
    return {size: exact.size, price, highest}
}
