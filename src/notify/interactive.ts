import type {RouterAction} from "./router.ts"

export type FetchLike = (url: string, init: {method: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal})=>Promise<{status: number, json: ()=>Promise<unknown>}>

const defaultFetch: FetchLike = async (url, init)=>{
    const res = await fetch(url, init)
    return {status: res.status, json: ()=>res.json() as Promise<unknown>}
}

export const parseAction = (data: string): RouterAction | null=>{
    if(data.startsWith("ack:")){
        const id = data.slice(4)
        return /^[0-9a-f]{6,64}$/.test(id) ? {type: "ack", id} : null
    }
    if(data.startsWith("clear:")){
        const key = data.slice(6)
        return /^(run|session|agent):.{1,200}$/s.test(key) ? {type: "clear", key} : null
    }
    return null
}

export type TelegramPollOptions = {
    token: string
    chatIds: string[]
    allowedUsers?: string[]
    onAction: (action: RouterAction, who: string)=>string
    apiBase?: string
    fetch?: FetchLike
    log?: (label: string, data: Record<string, unknown>)=>void
}

export const startTelegramPoller = (options: TelegramPollOptions)=>{
    const base = `${options.apiBase ?? "https://api.telegram.org"}/bot${options.token}`
    const call = options.fetch ?? defaultFetch
    const log = options.log ?? ((label: string, data: Record<string, unknown>)=>console.log(label, JSON.stringify(data)))
    let offset = 0
    let running = true
    const controller = new AbortController()
    const once = async ()=>{
        const res = await call(`${base}/getUpdates`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({offset, timeout: 25, allowed_updates: ["callback_query"]}), signal: controller.signal})
        const data = await res.json() as {result?: {update_id: number, callback_query?: {id: string, data?: string, from?: {id: number, username?: string}, message?: {chat?: {id: number}}}}[]}
        for(const update of data.result ?? []){
            offset = Math.max(offset, update.update_id + 1)
            const query = update.callback_query
            if(!query){
                continue
            }
            const chat = String(query.message?.chat?.id ?? "")
            let text = "Not allowed from this chat"
            const user = String(query.from?.id ?? "")
            if(options.chatIds.includes(chat)){
                const action = parseAction(query.data ?? "")
                if(action && action.type === "clear" && !(options.allowedUsers ?? []).includes(user)){
                    text = "Only users listed in allowed_users can clear a stop"
                }else{
                    try{
                        text = action ? options.onAction(action, `telegram:${query.from?.username ?? user}`) : "Unknown action"
                    }catch(error){
                        text = "Agent Gate could not do that"
                    }
                }
            }else{
                log("telegram action refused=>", {chat})
            }
            await call(`${base}/answerCallbackQuery`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({callback_query_id: query.id, text: text.slice(0, 190)}), signal: controller.signal})
        }
    }
    const loop = async ()=>{
        let backoff = 1000
        while(running){
            try{
                await once()
                backoff = 1000
            }catch(error){
                if(!running){
                    return
                }
                log("telegram poll failed=>", {error: error instanceof Error ? error.name : "error"})
                await new Promise((resolve)=>setTimeout(resolve, backoff).unref())
                backoff = Math.min(backoff * 2, 60000)
            }
        }
    }
    void loop()
    return {
        once,
        stop: ()=>{
            running = false
            controller.abort()
        }
    }
}

export type SocketLike = {
    send: (data: string)=>void
    close: ()=>void
    addEventListener: (type: string, listener: (event: {data?: unknown})=>void)=>void
}

export type SlackSocketOptions = {
    appToken: string
    allowedUsers?: string[]
    onAction: (action: RouterAction, who: string)=>string
    apiBase?: string
    fetch?: FetchLike
    connect?: (url: string)=>SocketLike
    log?: (label: string, data: Record<string, unknown>)=>void
}

export const handleSlackEnvelope = (raw: string, options: Pick<SlackSocketOptions, "allowedUsers" | "onAction" | "log">, reply: (data: string)=>void)=>{
    let envelope: {envelope_id?: string, type?: string, payload?: {user?: {id?: string}, actions?: {action_id?: string, value?: string}[]}}
    try{
        envelope = JSON.parse(raw)
    }catch(error){
        return null
    }
    if(envelope === null || typeof envelope !== "object"){
        return null
    }
    if(envelope.envelope_id){
        reply(JSON.stringify({envelope_id: envelope.envelope_id}))
    }
    if(envelope.type !== "interactive"){
        return null
    }
    const user = envelope.payload?.user?.id ?? "unknown"
    const pressed = envelope.payload?.actions?.[0]
    const action = pressed?.action_id === "agent_gate_clear" ? parseAction(`clear:${pressed.value ?? ""}`) : pressed?.action_id === "agent_gate_ack" ? parseAction(`ack:${pressed.value ?? ""}`) : null
    if(!action){
        return null
    }
    const allowed = options.allowedUsers ?? []
    if((action.type === "clear" || allowed.length > 0) && !allowed.includes(user)){
        options.log?.("slack action refused=>", {user, action: action.type})
        return null
    }
    return options.onAction(action, `slack:${user}`)
}

export const startSlackSocket = (options: SlackSocketOptions)=>{
    const call = options.fetch ?? defaultFetch
    const log = options.log ?? ((label: string, data: Record<string, unknown>)=>console.log(label, JSON.stringify(data)))
    const connect = options.connect ?? ((url: string)=>new WebSocket(url) as unknown as SocketLike)
    let running = true
    let socket: SocketLike | null = null
    let backoff = 1000
    const open = async ()=>{
        try{
            const res = await call(`${options.apiBase ?? "https://slack.com/api"}/apps.connections.open`, {method: "POST", headers: {authorization: `Bearer ${options.appToken}`, "content-type": "application/x-www-form-urlencoded"}})
            const data = await res.json() as {ok?: boolean, url?: string, error?: string}
            if(!data.ok || !data.url){
                throw new Error(data.error ?? `HTTP ${res.status}`)
            }
            const current = connect(data.url)
            socket = current
            backoff = 1000
            current.addEventListener("message", (event)=>{
                try{
                    handleSlackEnvelope(String(event.data ?? ""), {allowedUsers: options.allowedUsers, onAction: options.onAction, log}, (reply)=>current.send(reply))
                }catch(error){
                    log("slack action error=>", {error: error instanceof Error ? error.name : "error"})
                }
            })
            current.addEventListener("close", ()=>{
                if(running){
                    setTimeout(()=>void open(), backoff).unref()
                }
            })
        }catch(error){
            log("slack socket failed=>", {error: error instanceof Error ? error.message.slice(0, 120) : "error"})
            if(running){
                setTimeout(()=>void open(), backoff).unref()
                backoff = Math.min(backoff * 2, 60000)
            }
        }
    }
    void open()
    return {
        stop: ()=>{
            running = false
            socket?.close()
        }
    }
}
