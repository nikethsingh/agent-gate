import fs from "node:fs"
import path from "node:path"
import YAML from "yaml"
import {z, ZodError} from "zod"
import {clientSchema, providerSchema, type ClientEntry, type Policy, type ProviderEntry} from "../core/policy.ts"
import type {ClientProfile} from "../core/identity.ts"

export const dataDir = path.resolve(import.meta.dirname, "../../audiences")

const readData = <T>(file: string, key: string, schema: z.ZodType<T>)=>{
    const full = path.join(dataDir, file)
    if(!fs.existsSync(full)){
        return {} as Record<string, T>
    }
    const parsed = YAML.parse(fs.readFileSync(full, "utf8")) as Record<string, unknown> | null
    try{
        return z.record(z.string(), schema).parse(parsed?.[key] ?? {})
    }catch(error){
        if(error instanceof ZodError){
            throw new Error(`${file} is not valid: ${error.issues.map((issue)=>`${issue.path.join(".")}: ${issue.message}`).join("; ")}`)
        }
        throw error
    }
}

export const shippedClients = ()=>readData<ClientEntry>("clients.yaml", "clients", clientSchema)

export const shippedProviders = ()=>readData<ProviderEntry>("providers.yaml", "providers", providerSchema)

export const clientProfiles = (policy: Policy): ClientProfile[]=>{
    const merged = {...shippedClients(), ...policy.clients}
    return Object.entries(merged).map(([name, entry])=>({name, labels: entry.labels}))
}

type AgentOverride = Policy["agents"][string]

export const mergeOverride = (defaults: AgentOverride, own: AgentOverride | undefined): AgentOverride=>{
    if(!own){
        return defaults
    }
    const merged: AgentOverride = {...defaults, ...own}
    if(defaults.caps || own.caps){
        merged.caps = {}
        const run = {...defaults.caps?.run, ...own.caps?.run}
        const call = {...defaults.caps?.call, ...own.caps?.call}
        const agent = {...defaults.caps?.agent, ...own.caps?.agent}
        if(Object.keys(run).length > 0){
            merged.caps.run = run
        }
        if(Object.keys(call).length > 0){
            merged.caps.call = call
        }
        if(Object.keys(agent).length > 0){
            merged.caps.agent = agent
        }
    }
    if(defaults.exact_loop || own.exact_loop){
        const tools = [...(defaults.exact_loop?.ignore_tools ?? []), ...(own.exact_loop?.ignore_tools ?? [])]
        merged.exact_loop = {...defaults.exact_loop, ...own.exact_loop}
        if(tools.length > 0){
            merged.exact_loop.ignore_tools = [...new Set(tools)]
        }
    }
    if(defaults.actions || own.actions){
        merged.actions = {}
        for(const detector of ["budget_overrun", "exact_loop"] as const){
            const levels = {...defaults.actions?.[detector], ...own.actions?.[detector]}
            if(Object.keys(levels).length > 0){
                merged.actions[detector] = levels
            }
        }
    }
    return merged
}

export const withClientDefaults = (policy: Policy): Policy=>{
    const agents = {...policy.agents}
    for(const entry of Object.values({...shippedClients(), ...policy.clients})){
        if(!entry.defaults){
            continue
        }
        for(const label of entry.labels){
            if(label.gives === "agent" && label.from === "value" && label.value){
                agents[label.value] = mergeOverride(entry.defaults, policy.agents[label.value])
            }
        }
    }
    return {...policy, agents}
}

export const providers = (policy: Policy)=>{
    return {...shippedProviders(), ...policy.providers}
}

export const resolveUpstream = (value: string, known: Record<string, ProviderEntry>)=>{
    if(/^https?:\/\//i.test(value)){
        return {url: value, provider: null}
    }
    const entry = known[value]
    if(!entry){
        throw new Error(`unknown provider "${value}". Give an address such as https://api.example.com, or one of: ${Object.keys(known).sort().join(", ")}`)
    }
    return {url: entry.url, provider: value}
}

const audienceSchema = z.object({
    name: z.string(),
    client: z.string(),
    provider: z.string(),
    shape: z.string(),
    run_label: z.string(),
    agent_label: z.string(),
    status: z.enum(["tried", "untried", "not possible"]),
    guide: z.string().optional(),
    reason: z.string().optional()
}).strict()

export type Audience = z.infer<typeof audienceSchema>

export const audiences = (): Audience[]=>{
    const parsed = YAML.parse(fs.readFileSync(path.join(dataDir, "index.yaml"), "utf8")) as {audiences?: unknown}
    return z.array(audienceSchema).parse(parsed?.audiences ?? [])
}

export const audienceTable = (list: Audience[])=>{
    const rows = list.map((item)=>{
        const guide = item.guide ? `[guide](${item.guide})` : item.reason ?? ""
        return `| ${item.client} | ${item.provider} | ${item.run_label} | ${item.status} | ${guide} |`
    })
    return ["| Client | Provider | Run label | Status | Guide |", "| --- | --- | --- | --- | --- |", ...rows].join("\n")
}

export const tableStart = "<!-- audiences:start -->"
export const tableEnd = "<!-- audiences:end -->"

export const withAudienceTable = (readme: string, table: string)=>{
    const from = readme.indexOf(tableStart)
    const to = readme.indexOf(tableEnd)
    if(from < 0 || to < from){
        throw new Error("README.md has no audiences markers")
    }
    return `${readme.slice(0, from + tableStart.length)}\n${table}\n${readme.slice(to)}`
}
