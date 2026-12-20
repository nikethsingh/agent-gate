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
}

export const emptyPrices: PriceIndex = {size: 0, price: ()=>null}

const readPrice = (entry: unknown): Price | null=>{
    if(entry === null || typeof entry !== "object"){
        return null
    }
    const record = entry as Record<string, unknown>
    const input = record.input_cost_per_token
    const output = record.output_cost_per_token
    const cached = record.cache_read_input_token_cost
    const written = record.cache_creation_input_token_cost
    if(typeof input !== "number" || typeof output !== "number"){
        return null
    }
    return {input, output, cachedInput: typeof cached === "number" ? cached : null, cacheWriteInput: typeof written === "number" ? written : null}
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
    for(const [name, entry] of Object.entries(table as Record<string, unknown>)){
        if(name === "sample_spec"){
            continue
        }
        const price = readPrice(entry)
        if(!price){
            continue
        }
        exact.set(name, price)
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
    return {size: exact.size, price}
}
