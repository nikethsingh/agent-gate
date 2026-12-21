export type JudgeStep = {
    name: string
    args: string
    result: string
}

export type JudgeView = {
    task: string
    steps: JudgeStep[]
    toolsUsed?: string[]
}

export type ResponseSummary = {
    text: string
    toolCalls: boolean
}

const limit = (text: string, max: number)=>text.length > max ? `${text.slice(0, max)}…` : text

const textOf = (content: unknown): string=>{
    if(typeof content === "string"){
        return content
    }
    if(Array.isArray(content)){
        return content.map((part)=>{
            if(part !== null && typeof part === "object"){
                const record = part as Record<string, unknown>
                if(typeof record.text === "string"){
                    return record.text
                }
                if(record.type === "tool_result"){
                    return textOf(record.content)
                }
            }
            return ""
        }).filter(Boolean).join("\n")
    }
    return content === null || content === undefined ? "" : JSON.stringify(content)
}

type Message = {role?: string, content?: unknown, tool_calls?: {id?: string, function?: {name?: string, arguments?: unknown}}[], tool_call_id?: string}

export const openaiView = (raw: Record<string, unknown>): JudgeView=>{
    const messages = (Array.isArray(raw.messages) ? raw.messages : []) as Message[]
    let lastUser = -1
    messages.forEach((message, index)=>{
        if(message.role === "user" && messages[index - 1]?.role !== "tool"){
            lastUser = index
        }
    })
    const task = limit(textOf(messages[lastUser]?.content), 2000)
    const results = new Map<string, string>()
    for(const message of messages){
        if(message.role === "tool" && message.tool_call_id){
            results.set(message.tool_call_id, textOf(message.content))
        }
    }
    const steps: JudgeStep[] = []
    for(const message of messages.slice(lastUser + 1)){
        for(const call of message.role === "assistant" ? message.tool_calls ?? [] : []){
            const args = call.function?.arguments
            steps.push({name: call.function?.name ?? "tool", args: limit(typeof args === "string" ? args : JSON.stringify(args ?? {}), 600), result: limit(results.get(call.id ?? "") ?? "", 600)})
        }
    }
    const used = new Set<string>()
    for(const message of messages){
        for(const call of message.role === "assistant" ? message.tool_calls ?? [] : []){
            used.add(call.function?.name ?? "tool")
        }
    }
    return {task, steps: steps.slice(-12), toolsUsed: [...used]}
}

type Block = {type?: string, id?: string, name?: string, input?: unknown, tool_use_id?: string, content?: unknown, text?: string}

export const anthropicView = (raw: Record<string, unknown>): JudgeView=>{
    const messages = (Array.isArray(raw.messages) ? raw.messages : []) as {role?: string, content?: unknown}[]
    const blocks = (content: unknown)=>Array.isArray(content) ? content as Block[] : []
    let lastUser = -1
    messages.forEach((message, index)=>{
        if(message.role === "user" && !blocks(message.content).some((block)=>block.type === "tool_result")){
            lastUser = index
        }
    })
    const task = limit(textOf(messages[lastUser]?.content), 2000)
    const results = new Map<string, string>()
    for(const message of messages){
        for(const block of blocks(message.content)){
            if(block.type === "tool_result" && block.tool_use_id){
                results.set(block.tool_use_id, textOf(block.content))
            }
        }
    }
    const steps: JudgeStep[] = []
    for(const message of messages.slice(lastUser + 1)){
        for(const block of message.role === "assistant" ? blocks(message.content) : []){
            if(block.type === "tool_use"){
                steps.push({name: block.name ?? "tool", args: limit(JSON.stringify(block.input ?? {}), 600), result: limit(results.get(block.id ?? "") ?? "", 600)})
            }
        }
    }
    const used = new Set<string>()
    for(const message of messages){
        for(const block of message.role === "assistant" ? blocks(message.content) : []){
            if(block.type === "tool_use"){
                used.add(block.name ?? "tool")
            }
        }
    }
    return {task, steps: steps.slice(-12), toolsUsed: [...used]}
}

export const viewFor = (dialect: string, body: Buffer): JudgeView | null=>{
    try{
        const raw = JSON.parse(body.toString("utf8")) as Record<string, unknown>
        if(dialect === "openai-chat"){
            return openaiView(raw)
        }
        if(dialect === "anthropic-messages"){
            return anthropicView(raw)
        }
        return null
    }catch(error){
        return null
    }
}

export const summaryCollector = ()=>{
    const state: ResponseSummary = {text: "", toolCalls: false}
    const add = (text: unknown)=>{
        if(typeof text === "string" && state.text.length < 16000){
            state.text += text.slice(0, 16000 - state.text.length)
        }
    }
    const read = (data: unknown)=>{
        if(data === null || typeof data !== "object"){
            return
        }
        const record = data as Record<string, unknown>
        const choice = Array.isArray(record.choices) ? record.choices[0] as Record<string, unknown> | undefined : undefined
        if(choice){
            const delta = (choice.delta ?? choice.message) as Record<string, unknown> | undefined
            add(delta?.content)
            if(Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0){
                state.toolCalls = true
            }
        }
        if(record.type === "content_block_delta"){
            const delta = record.delta as Record<string, unknown> | undefined
            if(delta?.type === "text_delta"){
                add(delta.text)
            }
        }
        if(record.type === "content_block_start"){
            const block = record.content_block as Record<string, unknown> | undefined
            if(block?.type === "tool_use"){
                state.toolCalls = true
            }
        }
        if(Array.isArray(record.content) && record.type === "message"){
            for(const block of record.content as Block[]){
                if(block.type === "text"){
                    add(block.text)
                }
                if(block.type === "tool_use"){
                    state.toolCalls = true
                }
            }
        }
    }
    return {read, summary: ()=>state}
}
