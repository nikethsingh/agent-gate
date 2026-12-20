import fs from "node:fs"
import path from "node:path"
import {dialects} from "../../src/proxy/dialects/index.ts"
import type {Dialect} from "../../src/proxy/dialect.ts"
import {defaultPolicy} from "../../src/core/policy.ts"
import type {PostCallEvent, PreCallEvent} from "../../src/core/events.ts"
import type {HeaderBag} from "../../src/core/identity.ts"

export const fixturesRoot = path.resolve(import.meta.dirname, "../../fixtures")

export type Meta = {
    method: string
    path: string
    status: number
    stream: boolean
    ms: number
    headers: HeaderBag
    responseHeaders: HeaderBag
}

export type Fixture = {
    dir: string
    request: Buffer
    body: Record<string, unknown>
    response: Buffer
    meta: Meta
}

export const fixtureCase = (dialect: string, name: string): Fixture[]=>{
    const root = path.join(fixturesRoot, dialect, name)
    return fs.readdirSync(root).filter((entry)=>fs.statSync(path.join(root, entry)).isDirectory()).sort().map((entry)=>{
        const dir = path.join(root, entry)
        const request = fs.readFileSync(path.join(dir, "request.json"))
        return {
            dir,
            request,
            body: JSON.parse(request.toString("utf8")),
            response: fs.readFileSync(path.join(dir, "response.txt")),
            meta: JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"))
        }
    })
}

export const fixture = (dialect: string, name: string, index = 0)=>{
    const found = fixtureCase(dialect, name)[index]
    if(!found){
        throw new Error(`no fixture ${dialect}/${name}[${index}]`)
    }
    return found
}

export type CallEvents = {
    pre: PreCallEvent
    post: PostCallEvent
}

export const dialectNamed = (name: string): Dialect=>{
    const found = dialects.find((item)=>item.name === name)
    if(!found){
        throw new Error(`no dialect ${name}`)
    }
    return found
}

export const dialectOf = (item: Fixture)=>dialectNamed(path.basename(path.dirname(path.dirname(item.dir))))

export const callEvents = (item: Fixture, ts: number, headers?: HeaderBag): CallEvents=>{
    const dialect = dialectOf(item)
    const pre = dialect.toPreCall({body: item.request, headers: headers ?? item.meta.headers, ts, stepId: `step-${ts}`, config: defaultPolicy().identity})
    const observer = dialect.observe({pre, headers: item.meta.responseHeaders, started: ts})
    observer.push(item.response)
    const post = observer.finish({status: item.meta.status, ok: item.meta.status >= 200 && item.meta.status < 300, ts: ts + item.meta.ms})
    return {pre, post}
}

export const caseEvents = (dialect: string, name: string, start = 1_800_000_000_000, gap = 1000)=>{
    return fixtureCase(dialect, name).map((item, index)=>callEvents(item, start + index * gap))
}
