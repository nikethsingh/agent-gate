import {describe, it, expect, afterEach} from "vitest"
import http from "node:http"
import type {AddressInfo} from "node:net"
import {createNotifier} from "../../src/notify/index.ts"
import {alertFromDecision, failOpenAlert, type Alert} from "../../src/notify/alert.ts"
import {slackMessage} from "../../src/notify/slack.ts"
import {createCore} from "../../src/core/core.ts"
import {parsePolicy} from "../../src/core/policy.ts"
import type {PolicyDecision} from "../../src/core/events.ts"
import {caseEvents} from "../helpers/fixtures.ts"

const closers: (()=>Promise<void>)[] = []

afterEach(async ()=>{
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

const receiver = async (status = 200, delayMs = 0)=>{
    const bodies: {url: string, headers: http.IncomingHttpHeaders, body: string}[] = []
    const server = http.createServer((req, res)=>{
        const chunks: Buffer[] = []
        req.on("data", (chunk: Buffer)=>chunks.push(chunk))
        req.on("end", ()=>{
            bodies.push({url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8")})
            setTimeout(()=>{
                res.writeHead(status, {"content-type": "text/plain"})
                res.end(status === 200 ? "ok" : "no")
            }, delayMs)
        })
    })
    await new Promise<void>((resolve)=>server.listen(0, "127.0.0.1", ()=>resolve()))
    closers.push(()=>new Promise<void>((resolve)=>{
        server.closeAllConnections()
        server.close(()=>resolve())
    }))
    return {url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook/secret-path`, bodies}
}

const stopDecision = (): PolicyDecision=>{
    const core = createCore({policy: parsePolicy({actions: {exact_loop: {triggered: "stop"}}, agents: {}})})
    for(const {pre, post} of caseEvents("openai-chat", "draft-loop")){
        const decision = core.check(pre)
        if(decision.action === "stop"){
            return decision.decisions.find((item)=>item.action === "stop")!
        }
        core.report(post)
    }
    throw new Error("no stop")
}

describe("alerts", ()=>{
    it("builds the plan's alert shape from a real stop decision, with evidence and no content", ()=>{
        const alert = alertFromDecision(stopDecision())
        expect(Object.keys(alert)).toEqual(expect.arrayContaining(["severity", "detector", "action", "agent", "run_id", "summary", "cost_usd", "duration_s", "evidence", "suggested_fix", "links"]))
        expect(alert).toMatchObject({severity: "critical", detector: "exact_loop", action: "stop", run_id: "trace:47d530ae9e67c0cafa2d2c1a5042ae17"})
        expect(alert.evidence).toMatchObject({occurrences: 3, model_calls: 2})
        expect(typeof alert.evidence.first_bad_step).toBe("string")
        expect(JSON.stringify(alert)).not.toContain("parcel arrived damaged")
    })

    it("marks a burst of fail-opens critical", ()=>{
        expect(failOpenAlert({stage: "decide", recent: 1, total: 1, ts: 0}).severity).toBe("warning")
        expect(failOpenAlert({stage: "decide", recent: 10, total: 12, ts: 0}).severity).toBe("critical")
    })
})

describe("notifiers", ()=>{
    it("posts a Slack incoming-webhook message and the generic webhook's alert JSON", async ()=>{
        const slack = await receiver()
        const hook = await receiver()
        const notifier = createNotifier({slackUrl: slack.url, webhookUrl: hook.url, log: ()=>{}})
        const alert = alertFromDecision(stopDecision())
        expect(await notifier.send(alert)).toEqual([true, true])
        const message = JSON.parse(slack.bodies[0]!.body)
        expect(Object.keys(message)).toEqual(["text"])
        expect(message.text).toContain("Agent Gate stopped run")
        expect(message.text).toContain("trace:47d530ae9e67c0cafa2d2c1a5042ae17")
        expect(message.text).toContain("Suggested fix")
        expect(slack.bodies[0]!.headers["content-type"]).toBe("application/json")
        expect(JSON.parse(hook.bodies[0]!.body)).toEqual(alert)
    })

    it("sends warnings and stops, not observe-only verdicts", async ()=>{
        const hook = await receiver()
        const notifier = createNotifier({webhookUrl: hook.url, log: ()=>{}})
        const alert = alertFromDecision(stopDecision())
        await notifier.send({...alert, severity: "info", action: "observe"})
        await notifier.send({...alert, severity: "warning", action: "warn"})
        expect(hook.bodies).toHaveLength(1)
    })

    it("never throws when a channel fails, is slow or is down, and never logs its URL", async ()=>{
        const failing = await receiver(500)
        const slow = await receiver(200, 2000)
        const logs: string[] = []
        const notifier = createNotifier({slackUrl: failing.url, webhookUrl: slow.url, timeoutMs: 200, log: (label, data)=>logs.push(`${label} ${JSON.stringify(data)}`)})
        const started = Date.now()
        expect(await notifier.send(alertFromDecision(stopDecision()))).toEqual([false, false])
        expect(Date.now() - started).toBeLessThan(1500)
        const down = createNotifier({webhookUrl: "http://127.0.0.1:9/hook/secret-path", log: (label, data)=>logs.push(`${label} ${JSON.stringify(data)}`)})
        expect(await down.send(alertFromDecision(stopDecision()))).toEqual([false])
        expect(logs.length).toBe(3)
        expect(logs.join("\n")).not.toContain("secret-path")
    })

    it("escapes Slack markup in summaries", ()=>{
        const alert = alertFromDecision(stopDecision())
        const text = slackMessage({...alert, summary: "a <b> & c"} as Alert).text
        expect(text).toContain("a &lt;b&gt; &amp; c")
    })

    it("does nothing with no channels configured", async ()=>{
        const notifier = createNotifier({})
        expect(notifier.channels).toEqual([])
        expect(await notifier.send(alertFromDecision(stopDecision()))).toEqual([])
    })
})
