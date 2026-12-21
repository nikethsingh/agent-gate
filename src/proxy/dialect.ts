import type {HeaderBag, LabelRules} from "../core/identity.ts"
import type {PostCallEvent, PreCallEvent, Verdict} from "../core/events.ts"
import type {IdentityConfig} from "../core/policy.ts"

export type PreCallInput = {
    body: Buffer
    headers: HeaderBag
    ts: number
    stepId: string
    config: IdentityConfig
    rules?: LabelRules
    pathAgent?: string | null
}

export type ObserveInput = {
    pre: PreCallEvent
    headers: HeaderBag
    started: number
    maxBytes?: number
    tap?: (data: unknown)=>void
}

export type FinishInput = {
    status: number
    ok: boolean
    ts: number
}

export type Observer = {
    push: (chunk: Buffer)=>void
    finish: (result: FinishInput)=>PostCallEvent
}

export type NativeResponse = {
    status: number
    headers: Record<string, string>
    body: Buffer
}

export type Dialect = {
    name: string
    matches: (method: string, pathname: string)=>boolean
    toPreCall: (input: PreCallInput)=>PreCallEvent
    observe: (input: ObserveInput)=>Observer
    refusal: (verdict: Verdict)=>NativeResponse
    errorResponse: (status: number, message: string, type: string)=>NativeResponse
}

export class UnreadableRequest extends Error{
    override name = "UnreadableRequest"
}
