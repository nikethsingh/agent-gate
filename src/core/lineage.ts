import {createHash} from "node:crypto"
import {canonical} from "./hash.ts"

const step = (previous: string, part: unknown)=>{
    return createHash("sha256").update(previous).update("\u0000").update(canonical(part)).digest("hex").slice(0, 16)
}

export const assistantPrefixes = (head: unknown, messages: {role: string}[], turnStart: number)=>{
    const out: string[] = []
    let chain = step("", head ?? null)
    messages.forEach((message, index)=>{
        chain = step(chain, message)
        if(message.role === "assistant" && index > turnStart){
            out.push(chain)
        }
    })
    return out.slice(-64)
}

const opaque = (text: string)=>text.length >= 1000 && (text.startsWith("data:") || (/^[A-Za-z0-9+/=_\-\r\n]+$/.test(text) && /[0-9]/.test(text) && /[A-Z]/.test(text) && /[a-z]/.test(text)))

export const estimateTokens = (value: unknown)=>{
    let chars = 0
    const walk = (item: unknown)=>{
        if(typeof item === "string"){
            if(!opaque(item)){
                chars += item.length
            }
            return
        }
        if(typeof item === "number" || typeof item === "boolean"){
            chars += String(item).length
            return
        }
        if(Array.isArray(item)){
            for(const entry of item){
                walk(entry)
            }
            return
        }
        if(item !== null && typeof item === "object"){
            for(const [key, entry] of Object.entries(item as Record<string, unknown>)){
                chars += key.length
                walk(entry)
            }
        }
    }
    walk(value)
    return Math.ceil(chars / 4)
}

export const requestedOutput = (raw: Record<string, unknown>, fields: string[])=>{
    for(const field of fields){
        const value = raw[field]
        if(typeof value === "number" && Number.isFinite(value) && value > 0){
            return value
        }
    }
    return null
}
