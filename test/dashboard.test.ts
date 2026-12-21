import {describe, it, expect} from "vitest"
import fs from "node:fs"
import {createGateMetrics} from "../src/proxy/metrics.ts"

const dashboard = JSON.parse(fs.readFileSync("observability/dashboards/agent-gate.json", "utf8")) as Record<string, unknown>

const expressions = (value: unknown, out: string[] = [])=>{
    if(Array.isArray(value)){
        value.forEach((item)=>expressions(item, out))
    }else if(value !== null && typeof value === "object"){
        const source = (value as {datasource?: {type?: string}}).datasource
        if(source?.type === "loki" && "expr" in (value as Record<string, unknown>)){
            return out
        }
        for(const [key, item] of Object.entries(value as Record<string, unknown>)){
            if((key === "expr" || key === "definition") && typeof item === "string"){
                out.push(item)
            }else if(key === "query" && typeof item === "string" && item.includes("(")){
                out.push(item)
            }else{
                expressions(item, out)
            }
        }
    }
    return out
}

const emitted = ()=>{
    const metrics = createGateMetrics("test")
    const names = new Set(metrics.registry.names().map((item)=>item.name))
    names.add("agent_gate_metric_series_dropped_total")
    return names
}

const knownLabels = new Set(["gen_ai_agent_name", "gen_ai_request_model", "gen_ai_provider_name", "gen_ai_token_type", "decision", "detector", "signal", "level", "action", "scope", "limit", "reason", "stage", "error_type", "le", "job", "instance"])

describe("Grafana dashboard", ()=>{
    const exprs = expressions(dashboard)

    it("has a stable uid, UTC time and queries", ()=>{
        expect(dashboard.uid).toBe("agent-gate")
        expect(dashboard.timezone).toBe("utc")
        expect(exprs.length).toBeGreaterThan(20)
    })

    it("queries only metrics the proxy emits", ()=>{
        const names = emitted()
        const used = new Set(exprs.flatMap((expr)=>expr.match(/\b(?:agent_gate|gen_ai)_[a-z_]+/g) ?? []).filter((name)=>!knownLabels.has(name)))
        const missing = [...used].map((name)=>name.replace(/_(bucket|sum|count)$/, "")).filter((name)=>!names.has(name))
        expect(missing).toEqual([])
    })

    it("uses only labels the proxy emits", ()=>{
        const used = new Set<string>()
        for(const expr of exprs){
            for(const group of expr.match(/\{[^}]*\}/g) ?? []){
                for(const match of group.matchAll(/([a-z_]+)\s*(=~|!=|!~|=)/g)){
                    used.add(match[1] as string)
                }
            }
            for(const group of expr.match(/by \(([^)]*)\)/g) ?? []){
                group.replace(/^by \(|\)$/g, "").split(",").map((item)=>item.trim()).forEach((item)=>used.add(item))
            }
        }
        expect([...used].filter((label)=>!knownLabels.has(label))).toEqual([])
    })

    it("matches the generator", async ()=>{
        const before = fs.readFileSync("observability/dashboards/agent-gate.json", "utf8")
        const {execFileSync} = await import("node:child_process")
        execFileSync(process.execPath, ["scripts/build-dashboard.ts"], {stdio: "ignore"})
        expect(fs.readFileSync("observability/dashboards/agent-gate.json", "utf8")).toBe(before)
    })
})
