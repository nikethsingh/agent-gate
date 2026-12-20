import fs from "node:fs"
import path from "node:path"
import YAML from "yaml"
import {ZodError} from "zod"
import {parsePolicy, type Policy} from "../core/policy.ts"
import {buildPriceIndex, emptyPrices, type PriceIndex} from "../core/prices.ts"

export const loadPolicy = (file?: string): Policy=>{
    if(!file){
        return parsePolicy({})
    }
    const data = YAML.parse(fs.readFileSync(file, "utf8"))
    try{
        return parsePolicy(data ?? {})
    }catch(error){
        if(error instanceof ZodError){
            const problems = error.issues.map((issue)=>`${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")
            throw new Error(`policy ${file} is not valid: ${problems}`)
        }
        throw error
    }
}

export const loadPrices = (file?: string): PriceIndex=>{
    if(!file){
        return emptyPrices
    }
    return buildPriceIndex(JSON.parse(fs.readFileSync(file, "utf8")))
}

export const openEventLog = (file: string)=>{
    fs.mkdirSync(path.dirname(path.resolve(file)), {recursive: true})
    const stream = fs.createWriteStream(file, {flags: "a"})
    let failed = false
    stream.on("error", (error)=>{
        failed = true
        console.log("event log error=>", {error: error.name, code: (error as {code?: string}).code ?? null})
    })
    return {
        write: (entry: Record<string, unknown>)=>{
            if(!failed){
                stream.write(`${JSON.stringify(entry)}\n`)
            }
        },
        close: ()=>new Promise<void>((resolve)=>stream.end(()=>resolve()))
    }
}
