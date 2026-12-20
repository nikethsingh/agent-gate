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
