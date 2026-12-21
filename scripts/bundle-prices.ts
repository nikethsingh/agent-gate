import fs from "node:fs"
import {slimPrices} from "../src/core/prices.ts"

const start = ()=>{
    try{
        const source = process.argv[2]
        if(!source){
            console.log("usage=>", "node scripts/bundle-prices.ts <LiteLLM model_prices_and_context_window.json>")
            process.exit(1)
        }
        const slim = slimPrices(JSON.parse(fs.readFileSync(source, "utf8")))
        fs.writeFileSync("prices/litellm.json", `${JSON.stringify(slim)}\n`)
        console.log("bundled=>", Object.keys(slim).length)
    }catch(error){
        console.log("error=>", error instanceof Error ? error.message : String(error))
        process.exit(1)
    }
}
start();
