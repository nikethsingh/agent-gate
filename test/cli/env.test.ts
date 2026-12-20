import {describe, it, expect} from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {loadEnv} from "../../src/cli/env.ts"

const folder = (files: Record<string, string>)=>{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-gate-env-"))
    for(const [name, text] of Object.entries(files)){
        fs.writeFileSync(path.join(dir, name), text)
    }
    return dir
}

describe("env files", ()=>{
    it("reads .env, lets .env.local win, and never overrides the shell", ()=>{
        const dir = folder({".env": "A=from-env\nB=from-env\nC=\n", ".env.local": "B=from-local\nC=filled\n"})
        const target: Record<string, string | undefined> = {A: "from-shell"}
        const result = loadEnv(dir, target)
        expect(result.loaded).toEqual([".env", ".env.local"])
        expect(target).toEqual({A: "from-shell", B: "from-local", C: "filled"})
    })

    it("treats an empty value as unset, so a blank template does not hide a real value", ()=>{
        const dir = folder({".env": "KEY=\n"})
        const target: Record<string, string | undefined> = {}
        loadEnv(dir, target)
        expect(target.KEY).toBeUndefined()
    })

    it("works with no env files at all", ()=>{
        const dir = folder({})
        expect(loadEnv(dir, {})).toEqual({loaded: [], applied: []})
    })
})
