import * as openaiChat from "./openai-chat.ts"
import * as anthropicMessages from "./anthropic-messages.ts"
import type {Dialect} from "../dialect.ts"

export const dialects: Dialect[] = [openaiChat, anthropicMessages]

export const dialectFor = (method: string, pathname: string, list: Dialect[] = dialects)=>{
    return list.find((item)=>item.matches(method, pathname)) ?? null
}
