import net from "node:net"
import tls from "node:tls"

export type SmtpConfig = {
    host: string
    port: number
    secure?: boolean
    startTls?: "required" | "optional" | "off"
    user?: string
    password?: string
    timeoutMs?: number
    rejectUnauthorized?: boolean
}

export type MailMessage = {
    from: string
    to: string[]
    subject: string
    text: string
}

const clean = (value: string)=>{
    if(/[\r\n]/.test(value)){
        throw new Error("line breaks are not allowed in mail headers or addresses")
    }
    return value
}

const address = (value: string)=>{
    const match = /<([^<>]+)>\s*$/.exec(value)
    return clean(match ? match[1] as string : value.trim())
}

type Line = {code: number, text: string}

const reader = (socket: net.Socket | tls.TLSSocket)=>{
    let buffer = ""
    let failure: Error | null = null
    const waiting: {resolve: (reply: Line)=>void, reject: (error: Error)=>void}[] = []
    const ready: Line[] = []
    let lines: string[] = []
    const fail = (error: Error)=>{
        failure = failure ?? error
        while(waiting.length > 0){
            waiting.shift()?.reject(failure)
        }
    }
    const onClose = ()=>fail(new Error("the SMTP connection closed"))
    const onError = (error: Error)=>fail(error)
    const onData = (chunk: Buffer)=>{
        buffer += chunk.toString("utf8")
        if(buffer.length > 65536){
            socket.destroy()
            fail(new Error("the SMTP server sent an over-long line"))
            return
        }
        let at = buffer.indexOf("\n")
        while(at >= 0){
            const line = buffer.slice(0, at).replace(/\r$/, "")
            buffer = buffer.slice(at + 1)
            lines.push(line)
            if(/^\d{3} /.test(line) || /^\d{3}$/.test(line)){
                const reply = {code: Number(line.slice(0, 3)), text: lines.join("\n")}
                lines = []
                const next = waiting.shift()
                if(next){
                    next.resolve(reply)
                }else{
                    ready.push(reply)
                }
            }
            at = buffer.indexOf("\n")
        }
    }
    socket.on("data", onData)
    socket.on("close", onClose)
    socket.on("error", onError)
    return {
        next: ()=>new Promise<Line>((resolve, reject)=>{
            const early = ready.shift()
            if(early){
                resolve(early)
            }else if(failure){
                reject(failure)
            }else{
                waiting.push({resolve, reject})
                if(lines.length > 1000){
                    socket.destroy()
                    fail(new Error("the SMTP server sent too many lines"))
                }
            }
        }),
        detach: ()=>{
            socket.off("data", onData)
            socket.off("close", onClose)
            socket.off("error", onError)
        }
    }
}

export const sendMail = async (config: SmtpConfig, message: MailMessage)=>{
    const timeoutMs = config.timeoutMs ?? 10000
    const connect = ()=>new Promise<net.Socket | tls.TLSSocket>((resolve, reject)=>{
        const socket = config.secure ? tls.connect({host: config.host, port: config.port, servername: config.host, rejectUnauthorized: config.rejectUnauthorized ?? true}) : net.connect({host: config.host, port: config.port})
        socket.setTimeout(timeoutMs, ()=>socket.destroy(new Error("SMTP timed out")))
        socket.once(config.secure ? "secureConnect" : "connect", ()=>resolve(socket))
        socket.once("error", reject)
    })
    let socket = await connect()
    let io = reader(socket)
    const expect = async (codes: number[], what: string)=>{
        const reply = await io.next()
        if(!codes.includes(reply.code)){
            throw new Error(`SMTP ${what} failed: ${reply.code}`)
        }
        return reply
    }
    const say = async (line: string, codes: number[], what: string)=>{
        socket.write(`${line}\r\n`)
        return expect(codes, what)
    }
    try{
        await expect([220], "greeting")
        let hello = await say("EHLO agent-gate", [250], "EHLO")
        const startTls = config.startTls ?? "required"
        if(!config.secure && startTls !== "off"){
            if(/STARTTLS/i.test(hello.text)){
                await say("STARTTLS", [220], "STARTTLS")
                io.detach()
                socket = await new Promise<tls.TLSSocket>((resolve, reject)=>{
                    const secured = tls.connect({socket, servername: config.host, rejectUnauthorized: config.rejectUnauthorized ?? true})
                    secured.once("secureConnect", ()=>resolve(secured))
                    secured.once("error", reject)
                })
                io = reader(socket)
                hello = await say("EHLO agent-gate", [250], "EHLO after STARTTLS")
            }else if(startTls === "required"){
                throw new Error("the SMTP server does not offer STARTTLS; refusing to send the password in clear. Set startTls: off only for a local relay")
            }
        }
        if(config.user && config.password){
            const token = Buffer.from(`\u0000${config.user}\u0000${config.password}`).toString("base64")
            await say(`AUTH PLAIN ${token}`, [235], "AUTH")
        }
        await say(`MAIL FROM:<${address(message.from)}>`, [250], "MAIL FROM")
        for(const to of message.to){
            await say(`RCPT TO:<${address(to)}>`, [250, 251], "RCPT TO")
        }
        await say("DATA", [354], "DATA")
        const body = message.text.replace(/\r?\n/g, "\r\n").split("\r\n").map((line)=>line.startsWith(".") ? `.${line}` : line).join("\r\n")
        const headers = [
            `From: ${clean(message.from)}`,
            `To: ${message.to.map(clean).join(", ")}`,
            `Subject: ${clean(message.subject)}`,
            `Date: ${new Date().toUTCString()}`,
            "MIME-Version: 1.0",
            "Content-Type: text/plain; charset=utf-8",
            "Content-Transfer-Encoding: 8bit"
        ]
        socket.write(`${headers.join("\r\n")}\r\n\r\n${body}\r\n.\r\n`)
        await expect([250], "message")
        socket.write("QUIT\r\n")
    }finally{
        io.detach()
        socket.end()
        socket.destroy()
    }
}
