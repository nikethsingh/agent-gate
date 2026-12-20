import http from "node:http"
import type {AddressInfo} from "node:net"
import type {Fixture} from "./fixtures.ts"

export type Scripted = {
    status: number
    headers: Record<string, string>
    chunks: Buffer[]
    hold?: Promise<void>
    headerDelayMs?: number
}

export type Received = {
    method: string
    url: string
    headers: http.IncomingHttpHeaders
    body: Buffer
    closedEarly: boolean
}

export const fromFixture = (item: Fixture): Scripted=>{
    const headers: Record<string, string> = {}
    for(const [key, value] of Object.entries(item.meta.responseHeaders)){
        if(typeof value === "string" && key !== "date" && key !== "transfer-encoding"){
            headers[key] = value
        }
    }
    if(!item.meta.stream || headers["content-encoding"] !== undefined || !String(headers["content-type"] ?? "").includes("event-stream")){
        return {status: item.meta.status, headers, chunks: [item.response]}
    }
    const events = item.response.toString("utf8").split(/(?<=\n\n)/).filter((part)=>part !== "").map((part)=>Buffer.from(part, "utf8"))
    return {status: item.meta.status, headers, chunks: events}
}

export const startUpstream = async (script: (index: number, received: Received)=>Scripted)=>{
    const received: Received[] = []
    const server = http.createServer((req, res)=>{
        const chunks: Buffer[] = []
        req.on("data", (chunk: Buffer)=>chunks.push(chunk))
        req.on("end", async ()=>{
            const entry: Received = {method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks), closedEarly: false}
            received.push(entry)
            res.on("close", ()=>{
                if(!res.writableFinished){
                    entry.closedEarly = true
                }
            })
            const reply = script(received.length - 1, entry)
            if(reply.headerDelayMs){
                await new Promise((resolve)=>setTimeout(resolve, reply.headerDelayMs))
                if(res.destroyed || entry.closedEarly){
                    return
                }
            }
            res.writeHead(reply.status, reply.headers)
            const [first, ...rest] = reply.chunks
            if(first){
                res.write(first)
            }
            if(reply.hold){
                await reply.hold
            }
            for(const chunk of rest){
                if(res.destroyed){
                    return
                }
                res.write(chunk)
            }
            res.end()
        })
    })
    await new Promise<void>((resolve)=>server.listen(0, "127.0.0.1", ()=>resolve()))
    const port = (server.address() as AddressInfo).port
    return {
        url: `http://127.0.0.1:${port}`,
        received,
        close: ()=>new Promise<void>((resolve)=>{
            server.closeAllConnections()
            server.close(()=>resolve())
        })
    }
}
