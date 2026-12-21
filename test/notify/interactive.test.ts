import {describe, it, expect} from "vitest"
import {handleSlackEnvelope, parseAction, startTelegramPoller, type FetchLike} from "../../src/notify/interactive.ts"

describe("interactive alerts", ()=>{
    it("accepts only well-formed clear and ack actions", ()=>{
        expect(parseAction("ack:abc123def456")).toEqual({type: "ack", id: "abc123def456"})
        expect(parseAction("clear:run:hdr:r1")).toEqual({type: "clear", key: "run:hdr:r1"})
        expect(parseAction("clear:everything")).toBeNull()
        expect(parseAction("drop:table")).toBeNull()
    })

    it("acknowledges Slack envelopes, acts on allowed users and ignores the rest", ()=>{
        const replies: string[] = []
        const actions: string[] = []
        const options = {allowedUsers: ["U1"], onAction: (action: {type: string}, who: string)=>{
            actions.push(`${action.type}:${who}`)
            return "ok"
        }}
        const envelope = (user: string)=>JSON.stringify({envelope_id: "e1", type: "interactive", payload: {user: {id: user}, actions: [{action_id: "agent_gate_clear", value: "run:hdr:r1"}]}})
        handleSlackEnvelope(envelope("U1"), options, (reply)=>replies.push(reply))
        handleSlackEnvelope(envelope("U2"), options, (reply)=>replies.push(reply))
        expect(replies).toEqual([JSON.stringify({envelope_id: "e1"}), JSON.stringify({envelope_id: "e1"})])
        expect(actions).toEqual(["clear:slack:U1"])
    })

    it("polls Telegram for button presses and only obeys the configured chat", async ()=>{
        const calls: {url: string, body: unknown}[] = []
        let served = false
        const fetch: FetchLike = async (url, init)=>{
            calls.push({url, body: init.body ? JSON.parse(init.body) : null})
            if(url.endsWith("/getUpdates") && !served){
                served = true
                return {status: 200, json: async ()=>({ok: true, result: [
                    {update_id: 10, callback_query: {id: "q1", data: "ack:abc123def456", from: {id: 7, username: "oncall"}, message: {chat: {id: 42}}}},
                    {update_id: 11, callback_query: {id: "q2", data: "clear:run:hdr:r1", from: {id: 8}, message: {chat: {id: 99}}}}
                ]})}
            }
            if(url.endsWith("/getUpdates")){
                await new Promise((resolve)=>setTimeout(resolve, 5000))
                return {status: 200, json: async ()=>({ok: true, result: []})}
            }
            return {status: 200, json: async ()=>({ok: true})}
        }
        const actions: string[] = []
        const poller = startTelegramPoller({token: "123:abc", chatIds: ["42"], fetch, log: ()=>{}, onAction: (action, who)=>{
            actions.push(`${action.type}:${who}`)
            return "done"
        }})
        await new Promise((resolve)=>setTimeout(resolve, 50))
        poller.stop()
        expect(actions).toEqual(["ack:telegram:oncall"])
        const answers = calls.filter((call)=>call.url.endsWith("/answerCallbackQuery")).map((call)=>call.body as {text: string})
        expect(answers.map((answer)=>answer.text)).toEqual(["done", "Not allowed from this chat"])
        expect((calls.filter((call)=>call.url.endsWith("/getUpdates"))[1]?.body as {offset: number}).offset).toBe(12)
    })
})
