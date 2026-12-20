import {request} from "undici"

export type PostResult = {
    ok: boolean
    status: number
}

export const postJson = async (url: string, payload: unknown, timeoutMs: number): Promise<PostResult>=>{
    const res = await request(url, {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs
    })
    await res.body.dump()
    return {ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode}
}
