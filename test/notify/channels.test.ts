import {describe, it, expect, afterEach} from "vitest"
import net from "node:net"
import type {AddressInfo} from "node:net"
import {deliver, discordMessage, teamsMessage, telegramMessage, slackAppMessage, whatsappMessage, type Transport} from "../../src/notify/channels.ts"
import {createRouter, inQuietHours, notifySchema} from "../../src/notify/router.ts"
import {sendMail} from "../../src/notify/smtp.ts"
import type {Alert} from "../../src/notify/alert.ts"

const closers: (()=>void)[] = []
afterEach(()=>{
    while(closers.length > 0){
        closers.pop()?.()
    }
})

const alert = (over: Partial<Alert> = {}): Alert=>({severity: "critical", detector: "exact_loop", signal: "tool_consecutive", level: "triggered", action: "stop", agent: "support", run_id: "hdr:r1", session_id: null, scope: "run", key: "hdr:r1", summary: "check_order called 3 times <same>", cost_usd: 1.5, duration_s: 30, degraded: false, missing: [], evidence: {tool: "check_order"}, suggested_fix: "add a guard", clear_command: "agent-gate clear run:hdr:r1", links: {}, ts: "2026-12-21T10:00:00.000Z", ...over})

const fake = ()=>{
    const calls: {url: string, payload: unknown, headers: Record<string, string>}[] = []
    const transport: Transport = {
        postJson: async (url, payload, headers)=>{
            calls.push({url, payload, headers})
            return {ok: true, status: 200, detail: "{\"ok\":true}"}
        },
        postForm: async (url, form, headers)=>{
            calls.push({url, payload: form, headers})
            return {ok: true, status: 201}
        },
        mail: async (config, message)=>{
            calls.push({url: `smtp://${config.host}`, payload: message, headers: {}})
            return {ok: true, status: 250}
        }
    }
    return {calls, transport}
}

describe("channel formats", ()=>{
    it("builds Discord, Teams, Telegram, Slack app and WhatsApp messages", ()=>{
        expect(discordMessage(alert()).embeds[0]?.title).toBe("Agent Gate stopped run hdr:r1")
        expect(JSON.stringify(teamsMessage(alert()))).toContain("application/vnd.microsoft.card.adaptive")
        const telegram = telegramMessage(alert({id: "abc123"}), "42")
        expect(telegram.text).toContain("&lt;same&gt;")
        expect(telegram.reply_markup?.inline_keyboard[0]?.map((button)=>button.callback_data)).toEqual(["clear:run:hdr:r1", "ack:abc123"])
        expect(JSON.stringify(slackAppMessage(alert({id: "abc123"}), "C1"))).toContain("agent_gate_ack")
        expect(whatsappMessage(alert(), "+911234567890", "agent_gate_alert", "en").template.components[0]?.parameters.length).toBe(3)
    })

    it("sends each channel type to the right endpoint with its secret in a header, never in the body", async ()=>{
        const {calls, transport} = fake()
        await deliver({name: "t", type: "telegram", token: "123:abc", chatId: "42"}, alert(), transport)
        await deliver({name: "s", type: "slack_app", token: "xoxb-test", channel: "C1"}, alert(), transport)
        await deliver({name: "r", type: "resend", token: "re_test", from: "gate@example.com", to: ["ops@example.com"]}, alert(), transport)
        await deliver({name: "w", type: "whatsapp", token: "EAAtest", phoneId: "555", to: ["+911234567890"], template: "agent_gate_alert"}, alert(), transport)
        await deliver({name: "m", type: "sms", token: "twiliotoken", accountSid: "AC1", from: "+15550000000", to: ["+15551111111"]}, alert(), transport)
        expect(calls.map((call)=>call.url)).toEqual([
            "https://api.telegram.org/bot123:abc/sendMessage",
            "https://slack.com/api/chat.postMessage",
            "https://api.resend.com/emails",
            "https://graph.facebook.com/v21.0/555/messages",
            "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json"
        ])
        expect(calls[1]?.headers.authorization).toBe("Bearer xoxb-test")
        expect(calls[4]?.headers.authorization).toBe(`Basic ${Buffer.from("AC1:twiliotoken").toString("base64")}`)
        for(const call of calls.slice(1)){
            expect(JSON.stringify(call.payload)).not.toMatch(/xoxb-test|re_test|EAAtest|twiliotoken/)
        }
    })

    it("says what a channel is missing instead of sending half a message", async ()=>{
        const {transport} = fake()
        await expect(deliver({name: "t", type: "telegram", chatId: "42"}, alert(), transport)).rejects.toThrow(/needs a bot token/)
    })
})

describe("router", ()=>{
    const config = (input: unknown)=>notifySchema.parse(input)

    it("routes by severity and keeps quiet hours for non-critical alerts", async ()=>{
        const {calls, transport} = fake()
        const at = Date.parse("2026-12-21T23:30:00Z")
        const router = createRouter({config: config({channels: [
            {name: "slack", type: "webhook", url_env: "A", min_severity: "warning"},
            {name: "phone", type: "webhook", url_env: "B", min_severity: "warning", quiet_hours: {start: "22:00", end: "07:00", tz: "UTC", allow: "critical"}}
        ]}), env: {A: "http://a", B: "http://b"}, transport, now: ()=>at, timers: false, log: ()=>{}})
        await router.send(alert({severity: "warning", action: "warn"}))
        expect(calls.map((call)=>call.url)).toEqual(["http://a"])
        await router.send(alert({key: "hdr:r2", run_id: "hdr:r2"}))
        expect(calls.map((call)=>call.url)).toEqual(["http://a", "http://a", "http://b"])
        await router.send(alert({severity: "info", action: "observe"}))
        expect(calls.length).toBe(3)
    })

    it("works out quiet hours in the channel's time zone across midnight", ()=>{
        expect(inQuietHours(Date.parse("2026-12-21T17:00:00Z"), {start: "22:00", end: "07:00", tz: "Asia/Kolkata"})).toBe(true)
        expect(inQuietHours(Date.parse("2026-12-21T06:00:00Z"), {start: "22:00", end: "07:00", tz: "Asia/Kolkata"})).toBe(false)
    })

    it("groups a fleet of identical alerts into one follow-up", async ()=>{
        const {calls, transport} = fake()
        let at = 1_000_000
        const router = createRouter({config: config({channels: [{name: "slack", type: "webhook", url_env: "A"}], group: {window_s: 60, min_alerts: 3}}), env: {A: "http://a"}, transport, now: ()=>at, timers: false, log: ()=>{}})
        for(let index = 0; index < 10; index++){
            await router.send(alert({run_id: `hdr:r${index}`, key: `hdr:r${index}`}))
        }
        expect(calls.length).toBe(1)
        at += 61_000
        await router.tick()
        expect(calls.length).toBe(2)
        expect(String((calls[1]?.payload as Alert).summary)).toMatch(/^9 more alert\(s\) like this in the last 60s across 10 run\(s\)/)
    })

    it("escalates an unacknowledged critical alert down the chain and stops when acknowledged", async ()=>{
        const {calls, transport} = fake()
        let at = 0
        const router = createRouter({config: config({channels: [{name: "slack", type: "webhook", url_env: "A"}, {name: "phone", type: "webhook", url_env: "B"}, {name: "sms", type: "webhook", url_env: "C"}], escalate: {after_s: 600, order: ["slack", "phone", "sms"]}}), env: {A: "http://a", B: "http://b", C: "http://c"}, transport, now: ()=>at, timers: false, log: ()=>{}})
        await router.send(alert())
        expect(calls.map((call)=>call.url)).toEqual(["http://a"])
        at = 601_000
        await router.tick()
        expect(calls.map((call)=>call.url)).toEqual(["http://a", "http://b"])
        const id = router.pending()[0] as string
        expect(router.ack(id)).toBe(true)
        at = 1_300_000
        await router.tick()
        expect(calls.length).toBe(2)
    })

    it("sends a daily digest once a day at the set time", async ()=>{
        const {calls, transport} = fake()
        let at = Date.parse("2026-12-21T08:00:00Z")
        const router = createRouter({config: config({channels: [{name: "slack", type: "webhook", url_env: "A"}, {name: "mail", type: "webhook", url_env: "D", min_severity: "critical"}], digest: {channels: ["mail"], at: "09:00", tz: "UTC"}}), env: {A: "http://a", D: "http://d"}, transport, now: ()=>at, timers: false, log: ()=>{}})
        await router.send(alert({severity: "warning", action: "warn"}))
        await router.tick()
        expect(calls.filter((call)=>call.url === "http://d").length).toBe(0)
        at = Date.parse("2026-12-21T09:01:00Z")
        await router.tick()
        await router.tick()
        const digests = calls.filter((call)=>call.url === "http://d")
        expect(digests.length).toBe(1)
        expect(String((digests[0]?.payload as Alert).summary)).toContain("exact_loop tool_consecutive 1")
    })
})

describe("smtp", ()=>{
    const fakeServer = async (offerStartTls: boolean)=>{
        const transcript: string[] = []
        const server = net.createServer((socket)=>{
            socket.on("error", ()=>{})
            socket.write("220 fake ESMTP\r\n")
            let data = false
            socket.on("data", (chunk)=>{
                for(const line of chunk.toString("utf8").split("\r\n").filter((item)=>item !== "")){
                    transcript.push(line)
                    if(data){
                        if(line === "."){
                            data = false
                            socket.write("250 queued\r\n")
                        }
                        continue
                    }
                    if(line.startsWith("EHLO")){
                        socket.write(offerStartTls ? "250-fake\r\n250 STARTTLS\r\n" : "250-fake\r\n250 AUTH PLAIN\r\n")
                    }else if(line === "DATA"){
                        data = true
                        socket.write("354 go\r\n")
                    }else if(line === "QUIT"){
                        socket.end("221 bye\r\n")
                    }else{
                        socket.write(line.startsWith("AUTH") ? "235 ok\r\n" : "250 ok\r\n")
                    }
                }
            })
        })
        await new Promise<void>((resolve)=>server.listen(0, "127.0.0.1", ()=>resolve()))
        closers.push(()=>server.close())
        return {port: (server.address() as AddressInfo).port, transcript}
    }

    it("sends a message to a local relay and dot-stuffs the body", async ()=>{
        const {port, transcript} = await fakeServer(false)
        await sendMail({host: "127.0.0.1", port, startTls: "off", user: "u", password: "p"}, {from: "Agent Gate <gate@example.com>", to: ["ops@example.com"], subject: "Stopped", text: "line one\n.hidden dot\nend"})
        expect(transcript).toContain("MAIL FROM:<gate@example.com>")
        expect(transcript).toContain("RCPT TO:<ops@example.com>")
        expect(transcript).toContain("..hidden dot")
        expect(transcript.some((line)=>line.startsWith("AUTH PLAIN "))).toBe(true)
    })

    it("refuses to send a password when the server offers no STARTTLS", async ()=>{
        const {port} = await fakeServer(false)
        await expect(sendMail({host: "127.0.0.1", port, user: "u", password: "p"}, {from: "a@example.com", to: ["b@example.com"], subject: "x", text: "y"})).rejects.toThrow(/does not offer STARTTLS/)
    })

    it("rejects header injection", async ()=>{
        const {port} = await fakeServer(false)
        await expect(sendMail({host: "127.0.0.1", port, startTls: "off"}, {from: "a@example.com", to: ["b@example.com"], subject: "hi\r\nBcc: x@example.com", text: "y"})).rejects.toThrow(/line breaks/)
    })
})
