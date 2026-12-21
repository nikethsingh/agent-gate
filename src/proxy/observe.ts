import {StringDecoder} from "node:string_decoder"
import {headerValue} from "../core/identity.ts"
import type {PostCallEvent, Usage} from "../core/events.ts"
import {decode} from "./decode.ts"
import type {FinishInput, ObserveInput, Observer} from "./dialect.ts"

export type BodyReader = {
    event: (data: unknown)=>void
    whole: (data: unknown)=>void
    usage: ()=>Usage | null
}

export const observeBody = (input: ObserveInput, reader: BodyReader): Observer=>{
    const maxBytes = input.maxBytes ?? 16 * 1024 * 1024
    const encoding = (headerValue(input.headers, "content-encoding") ?? "").trim().toLowerCase()
    const contentType = (headerValue(input.headers, "content-type") ?? "").toLowerCase()
    const eventStream = contentType.includes("text/event-stream")
    const incremental = eventStream && (encoding === "" || encoding === "identity")
    const decoder = new StringDecoder("utf8")
    let pending = ""
    let chunks: Buffer[] = []
    let size = 0
    let overflow = false
    let failed = false

    const scanLine = (line: string)=>{
        const text = line.endsWith("\r") ? line.slice(0, -1) : line
        if(!text.startsWith("data:")){
            return
        }
        const payload = text.slice(5).trim()
        if(payload === "" || payload === "[DONE]"){
            return
        }
        try{
            const parsed = JSON.parse(payload)
            reader.event(parsed)
            input.tap?.(parsed)
        }catch(error){
            return
        }
    }

    const scanText = (text: string)=>{
        for(const line of text.split("\n")){
            scanLine(line)
        }
    }

    const push = (chunk: Buffer)=>{
        if(incremental){
            pending += decoder.write(chunk)
            const lines = pending.split("\n")
            pending = lines.pop() ?? ""
            for(const line of lines){
                scanLine(line)
            }
            if(pending.length > maxBytes){
                pending = ""
            }
            return
        }
        if(overflow){
            return
        }
        size += chunk.length
        if(size > maxBytes){
            overflow = true
            chunks = []
            return
        }
        chunks.push(chunk)
    }

    const finish = (result: FinishInput): PostCallEvent=>{
        if(incremental){
            pending += decoder.end()
            scanLine(pending)
            pending = ""
        }else if(!overflow && chunks.length > 0){
            try{
                const decoded = decode(Buffer.concat(chunks), encoding, maxBytes * 4)
                if(decoded){
                    const text = decoded.toString("utf8")
                    if(eventStream){
                        scanText(text)
                    }else{
                        const parsed = JSON.parse(text)
                        reader.whole(parsed)
                        input.tap?.(parsed)
                    }
                }
            }catch(error){
                failed = true
            }
            chunks = []
        }
        const pre = input.pre
        return {
            kind: "post_call",
            ts: result.ts,
            stepId: pre.stepId,
            runKey: pre.runKey,
            runKeySource: pre.runKeySource,
            sessionKey: pre.sessionKey,
            agent: pre.agent,
            agentSource: pre.agentSource,
            model: pre.model,
            fingerprint: pre.fingerprint,
            status: result.status,
            ok: result.ok,
            usage: failed ? null : reader.usage(),
            durationMs: Math.max(0, result.ts - input.started),
            ...(pre.estimatedInputTokens !== undefined ? {estimatedInputTokens: pre.estimatedInputTokens} : {})
        }
    }

    return {push, finish}
}
