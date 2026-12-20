import fs from "node:fs"
import path from "node:path"
import {parseEnv} from "node:util"

export const envFiles = [".env", ".env.local"]

export const readEnvFiles = (dir: string)=>{
    const merged: Record<string, string> = {}
    const loaded: string[] = []
    for(const name of envFiles){
        const file = path.join(dir, name)
        if(!fs.existsSync(file)){
            continue
        }
        const parsed = parseEnv(fs.readFileSync(file, "utf8"))
        for(const [key, value] of Object.entries(parsed)){
            if(value !== undefined && value !== ""){
                merged[key] = value
            }
        }
        loaded.push(name)
    }
    return {values: merged, loaded}
}

export const loadEnv = (dir: string, target: Record<string, string | undefined> = process.env)=>{
    const {values, loaded} = readEnvFiles(dir)
    const applied: string[] = []
    for(const [key, value] of Object.entries(values)){
        if(target[key] === undefined || target[key] === ""){
            target[key] = value
            applied.push(key)
        }
    }
    return {loaded, applied}
}
