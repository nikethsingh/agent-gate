import zlib from "node:zlib"

export const decode = (raw: Buffer, encoding: string, limit: number)=>{
    if(encoding === "" || encoding === "identity"){
        return raw
    }
    if(encoding === "gzip" || encoding === "x-gzip"){
        return zlib.gunzipSync(raw, {maxOutputLength: limit})
    }
    if(encoding === "deflate"){
        return zlib.inflateSync(raw, {maxOutputLength: limit})
    }
    if(encoding === "br"){
        return zlib.brotliDecompressSync(raw, {maxOutputLength: limit})
    }
    return null
}
