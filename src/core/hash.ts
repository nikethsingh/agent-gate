import {createHash} from "node:crypto"

export const hash = (value: string)=>{
    return createHash("sha256").update(value).digest("hex").slice(0, 16)
}

export const canonical = (value: unknown): string=>{
    if(Array.isArray(value)){
        return `[${value.map((item)=>canonical(item === undefined ? null : item)).join(",")}]`
    }
    if(value !== null && typeof value === "object"){
        const record = value as Record<string, unknown>
        const entries = Object.keys(record).filter((key)=>record[key] !== undefined).sort().map((key)=>`${JSON.stringify(key)}:${canonical(record[key])}`)
        return `{${entries.join(",")}}`
    }
    return JSON.stringify(value) ?? "null"
}

export const canonicalArguments = (raw: string)=>{
    try{
        return canonical(JSON.parse(raw))
    }catch(error){
        return raw
    }
}

const filled = (value: unknown)=>{
    if(value === null || value === undefined || value === false || value === 0 || value === ""){
        return false
    }
    if(Array.isArray(value)){
        return value.length > 0
    }
    if(typeof value === "object"){
        return Object.keys(value as Record<string, unknown>).length > 0
    }
    return true
}

export const looksLikeError = (text: string)=>{
    const trimmed = text.trim()
    if(/^(error|exception|fatal)\s*[:(\[]/i.test(trimmed) || /^traceback \(most recent call last\)/i.test(trimmed) || /^[A-Z][A-Za-z]*(Error|Exception):\s/.test(trimmed)){
        return true
    }
    if(trimmed.startsWith("{")){
        try{
            const parsed = JSON.parse(trimmed) as Record<string, unknown>
            if(parsed === null || typeof parsed !== "object" || Array.isArray(parsed)){
                return false
            }
            return filled(parsed.error) || parsed.success === false || parsed.ok === false || parsed.status === "error"
        }catch(error){
            return false
        }
    }
    return false
}

const emptyWords = new Set(["", "[]", "{}", "null", "none", "nothing", "no results", "no result", "no matches", "not found", "no data", "empty", "0 results"])

export const looksEmpty = (text: string)=>{
    const trimmed = text.trim().replace(/[.!]+$/, "").toLowerCase()
    if(emptyWords.has(trimmed)){
        return true
    }
    if(trimmed.startsWith("{") || trimmed.startsWith("[")){
        try{
            const parsed = JSON.parse(text.trim()) as unknown
            if(Array.isArray(parsed)){
                return parsed.length === 0
            }
            if(parsed !== null && typeof parsed === "object"){
                const values = Object.values(parsed as Record<string, unknown>)
                const lists = values.filter(Array.isArray) as unknown[][]
                return lists.length > 0 && lists.every((list)=>list.length === 0) || values.length === 0
            }
        }catch(error){
            return false
        }
    }
    return false
}
