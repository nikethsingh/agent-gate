import {describe, it, expect} from "vitest"
import fs from "node:fs"
import path from "node:path"
import {analyze} from "../src/cli/analyze.ts"
import {defaultPolicy} from "../src/core/policy.ts"
import {emptyPrices} from "../src/core/prices.ts"

const samples = path.resolve(import.meta.dirname, "../samples")
const report = (name: string)=>analyze([{file: name, text: fs.readFileSync(path.join(samples, name), "utf8")}], {policy: defaultPolicy(), prices: emptyPrices})
const triggered = (name: string)=>report(name).runs.flatMap((run)=>run.findings).filter((finding)=>finding.level === "triggered")

describe("sample traces", ()=>{
    it("claude-tool-loop: a real Claude tool loop, found at call 4", ()=>{
        const found = triggered("claude-tool-loop.jsonl")
        expect(found).toHaveLength(1)
        expect(found[0]).toMatchObject({detector: "exact_loop", at_call: 4})
    })

    it("draft-loop-stopped: the repeated request refused by the proxy, found at call 3", ()=>{
        const found = triggered("draft-loop-stopped.jsonl")
        expect(found).toHaveLength(1)
        expect(found[0]).toMatchObject({detector: "exact_loop", at_call: 3})
    })

    it("draft-loop-unstopped: two loops that ran 13 calls each with no Agent Gate", ()=>{
        const result = report("draft-loop-unstopped.jsonl")
        const loops = result.runs.filter((run)=>run.findings.some((finding)=>finding.level === "triggered"))
        expect(loops).toHaveLength(2)
        expect(loops.every((run)=>run.calls === 13)).toBe(true)
    })

    it("ok-polling and ok-retry: no finding", ()=>{
        expect(report("ok-polling.jsonl").runs.flatMap((run)=>run.findings)).toEqual([])
        expect(report("ok-retry.jsonl").runs.flatMap((run)=>run.findings)).toEqual([])
    })

    it("hold no message bodies and no keys", ()=>{
        for(const name of ["claude-tool-loop.jsonl", "draft-loop-stopped.jsonl", "ok-polling.jsonl", "ok-retry.jsonl"]){
            const text = fs.readFileSync(path.join(samples, name), "utf8")
            expect(text).not.toMatch(/"(content|messages|text)"\s*:/)
            expect(text).not.toMatch(/sk-ant-|x-api-key/)
        }
    })
})
