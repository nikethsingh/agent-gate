import {describe, it, expect} from "vitest"
import {spawnSync} from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const script = path.resolve("scripts/check-secrets.mjs")
const fakeKey = "sk-" + "A1b2C3d4".repeat(4)
const fakeJwt = ["eyJ" + "a".repeat(12), "eyJ" + "b".repeat(12), "c".repeat(12)].join(".")

const run = (args: string[], input?: string)=>{
    return spawnSync(process.execPath, [script, ...args], {input: input ?? "", encoding: "utf8"})
}

const tempDir = (files: Record<string, string>)=>{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-gate-secrets-"))
    for(const [name, content] of Object.entries(files)){
        const file = path.join(dir, name)
        fs.mkdirSync(path.dirname(file), {recursive: true})
        fs.writeFileSync(file, content)
    }
    return dir
}

describe("check-secrets", ()=>{
    it("passes a clean fixture directory", ()=>{
        const dir = tempDir({"fixtures/openai-chat/plain/request.json": JSON.stringify({model: "llama3.1:8b", messages: [{role: "user", content: "hi"}]})})
        expect(run([dir]).status).toBe(0)
    })

    it("flags a key-shaped string with its file and line, without printing it", ()=>{
        const dir = tempDir({"fixtures/meta.json": `{\n"note": "${fakeKey}"\n}`})
        const result = run([dir])
        expect(result.status).toBe(1)
        expect(result.stdout).toContain("meta.json:2: openai-style-key")
        expect(result.stdout).not.toContain(fakeKey)
    })

    it("flags a credential header field but not a redacted one", ()=>{
        const leaked = JSON.stringify({headers: {authorization: "Basic " + "dXNlcjpw".repeat(3)}})
        const redacted = JSON.stringify({headers: {authorization: "REDACTED"}})
        expect(run([tempDir({"leaked.json": leaked})]).status).toBe(1)
        expect(run([tempDir({"redacted.json": redacted})]).status).toBe(0)
    })

    it("skips node_modules", ()=>{
        const dir = tempDir({"node_modules/pkg/index.js": `const k = "${fakeKey}"`})
        expect(run([dir]).status).toBe(0)
    })

    it("scans standard input", ()=>{
        const result = run(["--stdin"], `token ${fakeJwt}`)
        expect(result.status).toBe(1)
        expect(result.stdout).toContain("stdin:1: jwt")
    })

    it("ignores a path that does not exist", ()=>{
        expect(run([path.join(os.tmpdir(), "agent-gate-no-such-path")]).status).toBe(0)
    })
})
