import fs from "node:fs"
import path from "node:path"
import {audiences, audienceTable, withAudienceTable} from "../src/cli/audiences.ts"

const start = ()=>{
    try{
        const file = path.resolve(import.meta.dirname, "../README.md")
        fs.writeFileSync(file, withAudienceTable(fs.readFileSync(file, "utf8"), audienceTable(audiences())))
        console.log("README audience table written=>", audiences().length)
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        process.exit(1)
    }
}
start()
