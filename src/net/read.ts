export const readLimited = async (body: AsyncIterable<unknown> & {destroy?: (error?: Error)=>void}, max: number)=>{
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of body){
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        size += buffer.length
        if(size > max){
            body.destroy?.()
            throw new Error(`the response was larger than ${max} bytes`)
        }
        chunks.push(buffer)
    }
    return Buffer.concat(chunks).toString("utf8")
}
