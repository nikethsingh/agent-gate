import fs from "node:fs"
import path from "node:path"
import {UnreadableRequest} from "../../src/proxy/dialect.ts"
import {dialects} from "../../src/proxy/dialects/index.ts"
import {callEvents, dialectOf, fixturesRoot, type Fixture} from "./fixtures.ts"

export type Expectation = {
    judged: boolean
    run_source: string | null
    session: boolean
    agent_source: string | null
    usage: {input: number, output: number, cached?: number} | null
    ok: boolean
}

export const readFixture = (dir: string): Fixture=>{
    const request = fs.readFileSync(path.join(dir, "request.json"))
    return {
        dir,
        request,
        body: JSON.parse(request.toString("utf8")),
        response: fs.readFileSync(path.join(dir, "response.txt")),
        meta: JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"))
    }
}

export const dialectFixtureDirs = ()=>{
    const dirs: string[] = []
    for(const dialect of dialects){
        const root = path.join(fixturesRoot, dialect.name)
        if(!fs.existsSync(root)){
            continue
        }
        for(const name of fs.readdirSync(root).sort()){
            const caseDir = path.join(root, name)
            if(!fs.statSync(caseDir).isDirectory()){
                continue
            }
            for(const step of fs.readdirSync(caseDir).sort()){
                const dir = path.join(caseDir, step)
                if(fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, "request.json"))){
                    dirs.push(dir)
                }
            }
        }
    }
    return dirs
}

export const describeFixture = (item: Fixture): Expectation=>{
    const dialect = dialectOf(item)
    if(!dialect.matches(item.meta.method, item.meta.path.split("?")[0] ?? "/")){
        return {judged: false, run_source: null, session: false, agent_source: null, usage: null, ok: item.meta.status >= 200 && item.meta.status < 300}
    }
    try{
        const {pre, post} = callEvents(item, 1_800_000_000_000)
        const usage = post.usage ? {input: post.usage.inputTokens, output: post.usage.outputTokens, ...(post.usage.cachedInputTokens !== undefined ? {cached: post.usage.cachedInputTokens} : {})} : null
        return {judged: true, run_source: pre.runKeySource, session: pre.sessionKey !== null, agent_source: pre.agentSource, usage, ok: post.ok}
    }catch(error){
        if(error instanceof UnreadableRequest){
            return {judged: false, run_source: null, session: false, agent_source: null, usage: null, ok: item.meta.status >= 200 && item.meta.status < 300}
        }
        throw error
    }
}
