import {describe, it, expect} from "vitest"
import * as openaiChat from "../../src/proxy/dialects/openai-chat.ts"
import * as anthropic from "../../src/proxy/dialects/anthropic-messages.ts"
import {createCore} from "../../src/core/core.ts"
import {defaultPolicy, parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import type {PreCallEvent} from "../../src/core/events.ts"

type Call = {name: string, args: string, result: string}

const toolTurn = (calls: Call[])=>{
    const messages: Record<string, unknown>[] = [{role: "system", content: "You are an operations agent."}, {role: "user", content: "Do the task."}]
    calls.forEach((call, index)=>{
        messages.push({role: "assistant", content: "", tool_calls: [{id: `call_${index}`, type: "function", function: {name: call.name, arguments: call.args}}]})
        messages.push({role: "tool", tool_call_id: `call_${index}`, content: call.result})
    })
    return {model: "m", messages}
}

const pre = (body: Record<string, unknown>, ts: number): PreCallEvent=>openaiChat.toPreCall({body: Buffer.from(JSON.stringify(body)), headers: {"x-agent-gate-run-id": "pattern-run"}, ts, stepId: `s${ts}`, config: defaultPolicy().identity})

const levels = (calls: Call[], detector: string, policy: PolicyInput = {})=>{
    const core = createCore({policy: parsePolicy(policy)})
    return calls.map((_, index)=>{
        const event = pre(toolTurn(calls.slice(0, index + 1)), 1000 + index * 1000)
        const decision = core.check(event)
        core.report({kind: "post_call", ts: event.ts + 10, stepId: event.stepId, runKey: event.runKey, runKeySource: event.runKeySource, sessionKey: null, agent: event.agent, agentSource: event.agentSource, model: "m", fingerprint: event.fingerprint, status: 200, ok: true, usage: {inputTokens: 100, outputTokens: 10}, durationMs: 10})
        return decision.decisions.filter((item)=>item.verdict.detector === detector).map((item)=>`${item.verdict.signal}:${item.verdict.level}:${item.action}`).join("+") || "-"
    })
}

const cycle = (rounds: number)=>Array.from({length: rounds}, ()=>[
    {name: "search", args: "{\"q\":\"atlantis keepers\"}", result: "{\"results\":[]}"},
    {name: "summarise", args: "{\"text\":\"\"}", result: "{\"complete\":false}"}
]).flat()

describe("cycle loop", ()=>{
    it("approaches on the second round of a two-step cycle and triggers on the third, warning by default", ()=>{
        expect(levels(cycle(3), "cycle_loop")).toEqual(["-", "-", "-", "tool_cycle:approaching:observe", "tool_cycle:approaching:observe", "tool_cycle:triggered:warn"])
    })

    it("stays silent when the cycle keeps bringing back new results", ()=>{
        const calls = Array.from({length: 6}, (_, index)=>[
            {name: "search", args: `{"q":"page ${index}"}`, result: `{"results":["doc${index}"]}`},
            {name: "read", args: `{"id":"doc${index}"}`, result: `body ${index}`}
        ]).flat()
        expect(levels(calls, "cycle_loop").every((level)=>level === "-")).toBe(true)
    })

    it("leaves a reviewer loop alone while each draft is new", ()=>{
        const calls = [0, 1, 2, 3].flatMap((round)=>[{name: "write_draft", args: `{"draft":"version ${round}"}`, result: "saved"}, {name: "review", args: `{"draft":"version ${round}"}`, result: "REJECTED: too long"}])
        expect(levels(calls, "cycle_loop").every((level)=>level === "-")).toBe(true)
    })

    it("leaves a single repeated tool to the exact-loop detector", ()=>{
        const calls = Array.from({length: 6}, ()=>({name: "check", args: "{}", result: "pending"}))
        expect(levels(calls, "cycle_loop").every((level)=>level === "-")).toBe(true)
    })

    it("can be promoted to stop for one agent", ()=>{
        expect(levels(cycle(3), "cycle_loop", {actions: {cycle_loop: {triggered: "stop"}}}).at(-1)).toBe("tool_cycle:triggered:stop")
    })
})

describe("stall", ()=>{
    const empty = (index: number)=>({name: ["list_files", "search_code", "read_file"][index % 3] as string, args: `{"q":"${index}"}`, result: "{\"matches\":[]}"})

    it("approaches on the second identical result from different calls and triggers on the third", ()=>{
        expect(levels([0, 1, 2].map(empty), "stall")).toEqual(["-", "same_result:approaching:observe", "same_result:triggered:warn"])
    })

    it("leaves short acknowledgements alone: writes that all return ok are not a stall", ()=>{
        const writes = [0, 1, 2, 3].map((index)=>({name: ["write_file", "create_ticket", "send_email", "update_crm"][index] as string, args: `{"n":${index}}`, result: "ok"}))
        expect(levels(writes, "stall").every((level)=>level === "-")).toBe(true)
    })

    it("leaves polling that ends alone", ()=>{
        const calls = [0, 1, 2, 3, 4].map((index)=>({name: "job_status", args: `{"job":"J1","poll":${index}}`, result: index < 4 ? `{"progress":${index * 25}}` : "{\"state\":\"done\"}"}))
        expect(levels(calls, "stall").every((level)=>level === "-")).toBe(true)
    })

    it("leaves the same call repeated with the same result to exact loop", ()=>{
        const calls = Array.from({length: 4}, ()=>({name: "check", args: "{}", result: "pending"}))
        expect(levels(calls, "stall").every((level)=>level === "-")).toBe(true)
    })

    it("marks the verdict degraded when tool arguments are missing", ()=>{
        const body = toolTurn([0, 1, 2].map(empty))
        for(const message of body.messages){
            for(const call of (message as {tool_calls?: {function: Record<string, unknown>, id: string}[]}).tool_calls ?? []){
                call.function.arguments = undefined
                call.function.name = `tool_${call.id}`
            }
        }
        const verdict = createCore({policy: defaultPolicy()}).check(pre(body, 1000)).decisions.find((item)=>item.verdict.detector === "stall")?.verdict
        expect(verdict?.degraded).toBe(true)
        expect(verdict?.missing).toContain("tool_arguments")
    })
})

describe("error cascade", ()=>{
    const failing = (index: number)=>({name: "send_email", args: index % 2 === 0 ? "{\"to\":\"ops@example.com\"}" : "{\"to\":\"ops@example.com\",\"retry\":true}", result: "{\"error\":\"SMTP 451 temporary failure\"}"})

    it("approaches on the third identical tool failure and triggers on the fourth", ()=>{
        expect(levels([0, 1, 2, 3].map(failing), "error_cascade")).toEqual(["-", "-", "tool_error:approaching:observe", "tool_error:triggered:warn"])
    })

    it("leaves different dead links alone, since each call asks for something new", ()=>{
        const calls = [0, 1, 2, 3, 4].map((index)=>({name: "fetch_url", args: `{"url":"https://example.com/${index}"}`, result: "Error: 404 Not Found"}))
        expect(levels(calls, "error_cascade").every((level)=>level === "-")).toBe(true)
    })

    it("leaves an old failure alone once the tool has worked again", ()=>{
        const calls = [{name: "get_rate", args: "{}", result: "{\"error\":\"timeout\"}"}, {name: "get_rate", args: "{}", result: "{\"error\":\"timeout\"}"}, {name: "get_rate", args: "{}", result: "{\"rate\":91.4}"}, {name: "get_rate", args: "{}", result: "{\"error\":\"timeout\"}"}, {name: "get_rate", args: "{}", result: "{\"error\":\"timeout\"}"}]
        expect(levels(calls, "error_cascade").every((level)=>level === "-")).toBe(true)
    })

    it("leaves a transient failure that then succeeds alone", ()=>{
        const calls = [{name: "get_rate", args: "{}", result: "{\"error\":\"timeout\"}"}, {name: "get_rate", args: "{}", result: "{\"error\":\"timeout\"}"}, {name: "get_rate", args: "{}", result: "{\"rate\":91.4}"}, {name: "convert", args: "{}", result: "{\"total\":9140}"}]
        expect(levels(calls, "error_cascade").every((level)=>level === "-")).toBe(true)
    })

    it("reads Anthropic's is_error flag", ()=>{
        const messages: Record<string, unknown>[] = [{role: "user", content: "Send the report."}]
        for(let index = 0; index < 4; index++){
            messages.push({role: "assistant", content: [{type: "tool_use", id: `tu_${index}`, name: "upload", input: {file: "report.pdf"}}]})
            messages.push({role: "user", content: [{type: "tool_result", tool_use_id: `tu_${index}`, is_error: true, content: "permission denied"}]})
        }
        const event = anthropic.toPreCall({body: Buffer.from(JSON.stringify({model: "m", max_tokens: 50, messages})), headers: {"x-agent-gate-run-id": "a1"}, ts: 1, stepId: "s", config: defaultPolicy().identity})
        expect(event.toolSteps?.every((step)=>step.error === true)).toBe(true)
        const verdict = createCore({policy: defaultPolicy()}).check(event).decisions.find((item)=>item.verdict.detector === "error_cascade")?.verdict
        expect(verdict?.level).toBe("triggered")
    })

    it("warns about an upstream error storm before the tenth identical failure is retried", ()=>{
        const core = createCore({policy: defaultPolicy()})
        const base = pre({model: "m", messages: [{role: "user", content: "hi"}]}, 1000)
        const signals: string[] = []
        for(let index = 0; index < 11; index++){
            const event = {...base, ts: 1000 + index, stepId: `u${index}`}
            const decision = core.check(event)
            signals.push(decision.decisions.filter((item)=>item.verdict.signal === "upstream_error").map((item)=>item.verdict.level).join("") || "-")
            core.report({kind: "post_call", ts: event.ts, stepId: event.stepId, runKey: event.runKey, runKeySource: event.runKeySource, sessionKey: null, agent: event.agent, agentSource: event.agentSource, model: "m", fingerprint: event.fingerprint, status: 429, ok: false, usage: null, durationMs: 5})
        }
        expect(signals.slice(8)).toEqual(["-", "approaching", "triggered"])
    })
})

describe("context bloat", ()=>{
    it("is off without a ceiling, then warns one call late from the previous response's usage", ()=>{
        const run = (policy: PolicyInput)=>{
            const core = createCore({policy: parsePolicy(policy)})
            const out: string[] = []
            for(let index = 0; index < 4; index++){
                const event = pre({model: "m", messages: [{role: "user", content: `page ${index}`}]}, 1000 + index * 1000)
                const decision = core.check(event)
                out.push(decision.decisions.filter((item)=>item.verdict.detector === "context_bloat").map((item)=>item.verdict.level).join("") || "-")
                core.report({kind: "post_call", ts: event.ts + 10, stepId: event.stepId, runKey: event.runKey, runKeySource: event.runKeySource, sessionKey: null, agent: event.agent, agentSource: event.agentSource, model: "m", fingerprint: event.fingerprint, status: 200, ok: true, usage: {inputTokens: (index + 1) * 4000, outputTokens: 10, cachedInputTokens: (index + 1) * 3000}, durationMs: 10})
            }
            return out
        }
        expect(run({})).toEqual(["-", "-", "-", "-"])
        expect(run({context_bloat: {max_input_tokens: 10000}})).toEqual(["-", "-", "approaching", "triggered"])
    })
})

describe("long honest work", ()=>{
    it("200 different tool calls in one turn raise no pattern verdict", ()=>{
        const calls = Array.from({length: 200}, (_, index)=>({name: index % 2 === 0 ? "read_file" : "edit_file", args: `{"path":"src/f${index}.ts"}`, result: `contents ${index}`}))
        const decision = createCore({policy: defaultPolicy()}).check(pre(toolTurn(calls), 1000))
        expect(decision.decisions.filter((item)=>["cycle_loop", "stall", "error_cascade", "context_bloat"].includes(item.verdict.detector))).toEqual([])
    })

    it("waiting between checks whose progress changes raises no pattern verdict", ()=>{
        const calls: Call[] = []
        for(let index = 0; index < 10; index++){
            calls.push({name: "wait", args: "{\"seconds\":30}", result: "ok"})
            calls.push({name: "check_job", args: "{\"job_id\":\"J-42\"}", result: `{"progress":${index * 10}}`})
        }
        for(const detector of ["cycle_loop", "stall", "error_cascade"]){
            expect(levels(calls, detector).every((level)=>level === "-")).toBe(true)
        }
    })
})

describe("what counts as an error or an empty result", ()=>{
    it("reads errors from their shape, not from the word", async ()=>{
        const {looksLikeError, looksEmpty} = await import("../../src/core/hash.ts")
        for(const text of ["Error: 404 Not Found", "Traceback (most recent call last):", "ValueError: bad input", "{\"error\":\"timeout\"}", "{\"ok\":false}", "{\"error\":{\"code\":5}}"]){
            expect(looksLikeError(text)).toBe(true)
        }
        for(const text of ["error handling is good", "Error codes reference: see docs", "{\"error\":\"\"}", "{\"error\":0}", "{\"error\":[]}", "{\"result\":\"ok\",\"error\":{}}", "{\"error\":null}"]){
            expect(looksLikeError(text)).toBe(false)
        }
        for(const text of ["[]", "{}", "No results.", "{\"matches\":[],\"hint\":\"try again\"}", "not found"]){
            expect(looksEmpty(text)).toBe(true)
        }
        for(const text of ["ok", "done", "{\"matches\":[1]}", "saved", "{\"status\":\"processing\"}"]){
            expect(looksEmpty(text)).toBe(false)
        }
    })
})

describe("span unwrapping keeps what tells results apart", ()=>{
    it("does not merge results that differ outside the wrapper", async ()=>{
        const {contentKey} = await import("../../src/spans/otlp.ts")
        const pairs: [unknown, unknown][] = [
            [{progress: 40, output: "pending"}, {progress: 80, output: "pending"}],
            [{outputs: "x", page: 1}, {outputs: "x", page: 2}],
            [{messages: [], cursor: "c1"}, {messages: [], cursor: "c2"}],
            [[{data: "a"}, {data: "z"}], [{data: "b"}, {data: "z"}]],
            [{role: "tool", content: "x", status: "error"}, {role: "tool", content: "x", status: "success"}]
        ]
        for(const [a, b] of pairs){
            expect(contentKey(a)).not.toBe(contentKey(b))
        }
        expect(contentKey({output: {lc: 1, type: "constructor", id: ["x"], kwargs: {content: "same", tool_call_id: "c1", status: "success"}}})).toBe(contentKey({type: "tool", data: {content: "same", tool_call_id: "c2", status: "success"}}))
    })
})
