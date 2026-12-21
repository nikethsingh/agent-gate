import fs from "node:fs"
import path from "node:path"

const patterns = [
    {kind: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/},
    {kind: "openai-style-key", re: /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}/},
    {kind: "bearer-token", re: /\bBearer\s+[A-Za-z0-9._~+\/=-]{20,}/},
    {kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/},
    {kind: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/},
    {kind: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/},
    {kind: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/},
    {kind: "slack-webhook", re: /hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/},
    {kind: "credential-field", re: /"(?:authorization|x-api-key|api-key|api_key|apikey)"\s*:\s*"(?!REDACTED|<)[^"]{12,}"/i}
]

const skipDirs = new Set(["node_modules", ".git", "dist", ".venv", "__pycache__", "bench-data"])
const skipFiles = /^\.env(\..+)?\.local$/

export const scanText = (text, label)=>{
    const hits = []
    const lines = text.split("\n")
    lines.forEach((line, index)=>{
        for(const {kind, re} of patterns){
            if(re.test(line)){
                hits.push(`${label}:${index + 1}: ${kind}`)
            }
        }
    })
    return hits
}

const scanFile = (file)=>{
    const stat = fs.statSync(file)
    if(stat.size > 5 * 1024 * 1024){
        return []
    }
    const buffer = fs.readFileSync(file)
    if(buffer.includes(0)){
        return []
    }
    return scanText(buffer.toString("utf8"), file)
}

const walk = (target, hits)=>{
    if(!fs.existsSync(target)){
        return
    }
    const stat = fs.statSync(target)
    if(stat.isFile()){
        hits.push(...scanFile(target))
        return
    }
    for(const entry of fs.readdirSync(target, {withFileTypes: true})){
        if(entry.isDirectory() && skipDirs.has(entry.name)){
            continue
        }
        if(entry.isFile() && skipFiles.test(entry.name)){
            continue
        }
        walk(path.join(target, entry.name), hits)
    }
}

const main = ()=>{
    const args = process.argv.slice(2)
    const hits = []
    if(args.includes("--stdin")){
        hits.push(...scanText(fs.readFileSync(0, "utf8"), "stdin"))
    }
    for(const target of args.filter((arg)=>arg !== "--stdin")){
        walk(target, hits)
    }
    if(hits.length > 0){
        console.log(hits.join("\n"))
        process.exit(1)
    }
}

if(import.meta.url === `file://${process.argv[1]}`){
    main()
}
