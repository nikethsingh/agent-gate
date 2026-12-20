import fs from "node:fs"
import path from "node:path"
import {describeFixture, dialectFixtureDirs, readFixture} from "../test/helpers/expect.ts"

const start = ()=>{
    try{
        const force = process.argv.includes("--force")
        let written = 0
        for(const dir of dialectFixtureDirs()){
            const file = path.join(dir, "expect.json")
            if(fs.existsSync(file) && !force){
                continue
            }
            fs.writeFileSync(file, `${JSON.stringify(describeFixture(readFixture(dir)), null, 4)}\n`)
            console.log("wrote=>", path.relative(process.cwd(), file))
            written++
        }
        console.log("expect files written=>", written)
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        process.exit(1)
    }
}
start()
