import http from "node:http"
import https from "node:https"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"

const port = Number(process.argv[2] || process.env.RECORDER_PORT || 11500)
const upstream = new URL(process.argv[3] || process.env.UPSTREAM || "http://127.0.0.1:11434")
const logFile = process.env.RECORDINGS || path.join(import.meta.dirname, ".recordings", "recordings.jsonl")
const recordDir = process.env.RECORD_DIR || ""
const secretHeaders = /^(authorization|x-api-key|api-key|cookie|set-cookie|proxy-authorization|x-agent-gate-token)$/i

const hash = (value)=>crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 12)
const text = (content)=>typeof content === "string" ? content : JSON.stringify(content ?? "")
let seq = 0

fs.mkdirSync(path.dirname(logFile), {recursive: true})

const safeHeaders = (headers)=>{
    const out = {}
    for(const [key, value] of Object.entries(headers)){
        out[key] = secretHeaders.test(key) ? "REDACTED" : value
    }
    return out
}

const summariseRequest = (body, rec)=>{
    if(Array.isArray(body.messages)){
        const messages = body.messages
        const users = messages.filter((m)=>m.role === "user")
        rec.kind = "chat"
        rec.model = body.model
        rec.stream = Boolean(body.stream)
        rec.user = body.user ?? null
        rec.nMessages = messages.length
        rec.roles = messages.map((m)=>m.role).join(",")
        rec.systemHash = hash(text(body.system ?? messages.filter((m)=>m.role === "system").map((m)=>m.content)))
        rec.prefixHash = hash(rec.systemHash + text(users[0]?.content))
        rec.requestHash = hash(JSON.stringify({model: body.model, system: body.system, messages}))
        rec.firstUser = text(users[0]?.content).slice(0, 120)
        rec.lastUser = text(users.at(-1)?.content).slice(0, 120)
        rec.toolsOffered = (body.tools || []).map((t)=>t.function?.name ?? t.name)
        rec.toolCallsInHistory = messages.flatMap((m)=>(m.tool_calls || []).map((tc)=>`${tc.function?.name}#${hash(tc.function?.arguments)}`))
        rec.toolResultsInHistory = messages.filter((m)=>m.role === "tool").map((m)=>hash(text(m.content)))
        return
    }
    rec.kind = body.input !== undefined ? "embeddings" : "other"
    rec.model = body.model
}

const summariseResponse = (raw, stream)=>{
    if(!stream){
        const data = JSON.parse(raw)
        const message = data.choices?.[0]?.message
        return {usage: data.usage ?? null, finish: data.choices?.[0]?.finish_reason ?? data.stop_reason ?? null, toolCalls: (message?.tool_calls || []).map((t)=>t.function?.name), contentLen: message?.content?.length ?? 0}
    }
    let usage = null
    let finish = null
    let contentLen = 0
    const toolCalls = []
    for(const line of raw.split("\n")){
        if(!line.startsWith("data: ") || line.includes("[DONE]")){
            continue
        }
        const data = JSON.parse(line.slice(6))
        if(data.usage){
            usage = data.usage
        }
        const choice = data.choices?.[0]
        if(choice?.finish_reason){
            finish = choice.finish_reason
        }
        if(choice?.delta?.content){
            contentLen += choice.delta.content.length
        }
        for(const tc of choice?.delta?.tool_calls || []){
            if(tc.function?.name){
                toolCalls.push(tc.function.name)
            }
        }
    }
    return {usage, finish, toolCalls, contentLen}
}

const writeFixture = (rec, body, raw)=>{
    const dir = path.join(recordDir, `${String(rec.id).padStart(3, "0")}-${rec.kind}`)
    fs.mkdirSync(dir, {recursive: true})
    fs.writeFileSync(path.join(dir, "request.json"), JSON.stringify(body, null, 4) + "\n")
    fs.writeFileSync(path.join(dir, "response.txt"), raw)
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({method: rec.method, path: rec.path, status: rec.status, stream: rec.stream ?? false, ms: rec.ms, headers: rec.headers, responseHeaders: rec.responseHeaders ?? {}}, null, 4) + "\n")
}

const server = http.createServer((req, res)=>{
    const chunks = []
    req.on("data", (chunk)=>chunks.push(chunk))
    req.on("end", ()=>{
        const body = Buffer.concat(chunks)
        const started = Date.now()
        const rec = {id: ++seq, ts: new Date().toISOString(), method: req.method, path: req.url, bodyBytes: body.length, headers: safeHeaders(req.headers)}
        let parsed = null
        try{
            parsed = JSON.parse(body.toString())
        }catch(error){
            parsed = null
        }
        if(parsed){
            summariseRequest(parsed, rec)
        }
        const target = new URL(req.url, upstream)
        const client = target.protocol === "https:" ? https : http
        const headers = {...req.headers, host: target.host, "content-length": body.length}
        delete headers["transfer-encoding"]
        const upstreamReq = client.request(target, {method: req.method, headers}, (upstreamRes)=>{
            res.writeHead(upstreamRes.statusCode, upstreamRes.headers)
            const out = []
            upstreamRes.on("data", (chunk)=>{
                out.push(chunk)
                res.write(chunk)
            })
            upstreamRes.on("end", ()=>{
                res.end()
                rec.status = upstreamRes.statusCode
                rec.ms = Date.now() - started
                rec.responseHeaders = safeHeaders(upstreamRes.headers)
                const bytes = Buffer.concat(out)
                const raw = bytes.toString()
                if(rec.kind === "chat"){
                    try{
                        rec.resp = summariseResponse(raw, rec.stream)
                    }catch(error){
                        rec.resp = {parseError: String(error).slice(0, 120)}
                    }
                }
                if(recordDir && parsed){
                    writeFixture(rec, parsed, bytes)
                }
                fs.appendFileSync(logFile, JSON.stringify(rec) + "\n")
            })
        })
        upstreamReq.on("error", (error)=>{
            rec.error = String(error)
            fs.appendFileSync(logFile, JSON.stringify(rec) + "\n")
            res.writeHead(502)
            res.end(String(error))
        })
        upstreamReq.end(body)
    })
})

const start = async ()=>{
    try{
        server.listen(port, ()=>{
            console.log(`recorder listening on :${port} -> ${upstream.origin}, log ${logFile}${recordDir ? `, fixtures ${recordDir}` : ""}`)
        })
    }catch(error){
        console.log("error=>", error)
        process.exit(1)
    }
}
start()
