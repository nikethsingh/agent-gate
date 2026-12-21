import {request} from "undici"
import {readLimited} from "../net/read.ts"
import {slackMessage} from "./slack.ts"
import {sendMail, type SmtpConfig} from "./smtp.ts"
import type {Alert} from "./alert.ts"

export type ChannelType = "slack" | "slack_app" | "webhook" | "discord" | "teams" | "telegram" | "email" | "resend" | "whatsapp" | "sms"

export type ChannelConfig = {
    name: string
    type: ChannelType
    url?: string
    token?: string
    chatId?: string
    channel?: string
    to?: string[]
    from?: string
    phoneId?: string
    template?: string
    language?: string
    accountSid?: string
    smtp?: SmtpConfig
    apiBase?: string
}

export type Delivery = {ok: boolean, status: number, detail?: string}

export type Transport = {
    postJson: (url: string, payload: unknown, headers: Record<string, string>, timeoutMs: number)=>Promise<Delivery>
    postForm: (url: string, form: Record<string, string>, headers: Record<string, string>, timeoutMs: number)=>Promise<Delivery>
    mail: (config: SmtpConfig, message: {from: string, to: string[], subject: string, text: string})=>Promise<Delivery>
}

export const defaultTransport: Transport = {
    postJson: async (url, payload, headers, timeoutMs)=>{
        const res = await request(url, {method: "POST", headers: {"content-type": "application/json", ...headers}, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs), headersTimeout: timeoutMs, bodyTimeout: timeoutMs})
        const text = await readLimited(res.body, 1024 * 1024)
        return {ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, detail: text.slice(0, 200)}
    },
    postForm: async (url, form, headers, timeoutMs)=>{
        const res = await request(url, {method: "POST", headers: {"content-type": "application/x-www-form-urlencoded", ...headers}, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(timeoutMs), headersTimeout: timeoutMs, bodyTimeout: timeoutMs})
        const text = await readLimited(res.body, 1024 * 1024)
        return {ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, detail: text.slice(0, 200)}
    },
    mail: async (config, message)=>{
        await sendMail(config, message)
        return {ok: true, status: 250}
    }
}

const title = (alert: Alert)=>{
    if(alert.detector.startsWith("agent_gate_digest")){
        return "Agent Gate daily digest"
    }
    if(alert.detector.startsWith("agent_gate_")){
        return `Agent Gate: ${alert.detector.replace(/^agent_gate_/, "").replace(/_/g, " ")}`
    }
    return alert.action === "stop" ? `Agent Gate stopped ${alert.scope} ${alert.key}` : `Agent Gate warns about ${alert.scope} ${alert.key}`
}

export const plainText = (alert: Alert)=>{
    const lines = [title(alert), alert.summary]
    if(!alert.detector.startsWith("agent_gate_")){
        lines.push(`Detector ${alert.detector} (${alert.level}), agent ${alert.agent}, run ${alert.run_id}`)
        lines.push(`Spent $${alert.cost_usd.toFixed(2)} over ${alert.duration_s}s`)
    }
    lines.push(`Suggested fix: ${alert.suggested_fix}`)
    if(alert.clear_command){
        lines.push(`Unblock: ${alert.clear_command}`)
    }
    if(alert.id){
        lines.push(`Alert ${alert.id} at ${alert.ts}`)
    }
    return lines.join("\n")
}

const colour: Record<string, number> = {critical: 0xb3261e, warning: 0xb26a00, info: 0x2f5bd3}

export const discordMessage = (alert: Alert)=>({
    username: "Agent Gate",
    embeds: [{
        title: title(alert).slice(0, 250),
        description: alert.summary.slice(0, 2000),
        color: colour[alert.severity],
        fields: [
            ...(alert.detector.startsWith("agent_gate_") ? [] : [{name: "Detector", value: `${alert.detector} (${alert.level})`, inline: true}, {name: "Agent", value: alert.agent.slice(0, 200), inline: true}, {name: "Run", value: alert.run_id.slice(0, 200) || "-", inline: true}]),
            {name: "Suggested fix", value: alert.suggested_fix.slice(0, 1000)},
            ...(alert.clear_command ? [{name: "Unblock", value: `\`${alert.clear_command.slice(0, 900)}\``}] : [])
        ],
        timestamp: alert.ts
    }]
})

export const teamsMessage = (alert: Alert)=>({
    type: "message",
    attachments: [{
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.4",
            body: [
                {type: "TextBlock", size: "Medium", weight: "Bolder", text: title(alert), wrap: true, color: alert.severity === "critical" ? "Attention" : alert.severity === "warning" ? "Warning" : "Default"},
                {type: "TextBlock", text: alert.summary, wrap: true},
                {type: "FactSet", facts: [
                    ...(alert.detector.startsWith("agent_gate_") ? [] : [{title: "Detector", value: `${alert.detector} (${alert.level})`}, {title: "Agent", value: alert.agent}, {title: "Run", value: alert.run_id || "-"}]),
                    {title: "Suggested fix", value: alert.suggested_fix},
                    ...(alert.clear_command ? [{title: "Unblock", value: alert.clear_command}] : [])
                ]}
            ]
        }
    }]
})

const html = (text: string)=>text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

export const telegramMessage = (alert: Alert, chatId: string)=>{
    const buttons: {text: string, callback_data: string}[] = []
    if(alert.clear_command && alert.scope && alert.key){
        const data = `clear:${alert.scope}:${alert.key}`
        if(Buffer.byteLength(data) <= 64){
            buttons.push({text: "Clear the stop", callback_data: data})
        }
    }
    if(alert.id && alert.severity === "critical"){
        buttons.push({text: "Acknowledge", callback_data: `ack:${alert.id}`})
    }
    return {
        chat_id: chatId,
        parse_mode: "HTML",
        text: `<b>${html(title(alert))}</b>\n${html(alert.summary)}\n\n<i>${html(alert.suggested_fix)}</i>${alert.clear_command ? `\n<code>${html(alert.clear_command)}</code>` : ""}`.slice(0, 4000),
        ...(buttons.length > 0 ? {reply_markup: {inline_keyboard: [buttons]}} : {})
    }
}

export const slackAppMessage = (alert: Alert, channel: string)=>{
    const base = slackMessage(alert)
    const actions: Record<string, unknown>[] = []
    if(alert.clear_command && alert.key){
        actions.push({type: "button", text: {type: "plain_text", text: "Clear the stop"}, style: "danger", action_id: "agent_gate_clear", value: `${alert.scope}:${alert.key}`.slice(0, 2000)})
    }
    if(alert.id && alert.severity === "critical"){
        actions.push({type: "button", text: {type: "plain_text", text: "Acknowledge"}, action_id: "agent_gate_ack", value: alert.id})
    }
    return {
        channel,
        text: base.text,
        blocks: [{type: "section", text: {type: "mrkdwn", text: base.text.slice(0, 2900)}}, ...(actions.length > 0 ? [{type: "actions", elements: actions}] : [])]
    }
}

export const whatsappMessage = (alert: Alert, to: string, template: string, language: string)=>({
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
        name: template,
        language: {code: language},
        components: [{type: "body", parameters: [
            {type: "text", text: title(alert).slice(0, 200)},
            {type: "text", text: alert.summary.slice(0, 600)},
            {type: "text", text: alert.suggested_fix.slice(0, 300)}
        ]}]
    }
})

export const smsText = (alert: Alert)=>`${title(alert)}: ${alert.summary}`.slice(0, 300)

export const deliver = async (config: ChannelConfig, alert: Alert, transport: Transport, timeoutMs = 5000): Promise<Delivery>=>{
    const need = (value: string | undefined, what: string)=>{
        if(!value){
            throw new Error(`channel ${config.name} (${config.type}) needs ${what}`)
        }
        return value
    }
    switch(config.type){
        case "slack":
            return transport.postJson(need(config.url, "a webhook url"), slackMessage(alert), {}, timeoutMs)
        case "webhook":
            return transport.postJson(need(config.url, "a url"), alert, {}, timeoutMs)
        case "discord":
            return transport.postJson(need(config.url, "a webhook url"), discordMessage(alert), {}, timeoutMs)
        case "teams":
            return transport.postJson(need(config.url, "a workflow webhook url"), teamsMessage(alert), {}, timeoutMs)
        case "telegram":
            return transport.postJson(`${config.apiBase ?? "https://api.telegram.org"}/bot${need(config.token, "a bot token")}/sendMessage`, telegramMessage(alert, need(config.chatId, "a chat id")), {}, timeoutMs)
        case "slack_app": {
            const result = await transport.postJson(`${config.apiBase ?? "https://slack.com/api"}/chat.postMessage`, slackAppMessage(alert, need(config.channel, "a channel id")), {authorization: `Bearer ${need(config.token, "a bot token")}`}, timeoutMs)
            return result.ok && result.detail?.includes("\"ok\":false") ? {...result, ok: false} : result
        }
        case "resend":
            return transport.postJson(`${config.apiBase ?? "https://api.resend.com"}/emails`, {from: need(config.from, "a from address"), to: config.to ?? [], subject: title(alert), text: plainText(alert)}, {authorization: `Bearer ${need(config.token, "an API key")}`}, timeoutMs)
        case "email":
            if(!config.smtp){
                throw new Error(`channel ${config.name} (email) needs smtp settings`)
            }
            return transport.mail(config.smtp, {from: need(config.from, "a from address"), to: config.to ?? [], subject: title(alert), text: plainText(alert)})
        case "whatsapp":
            return transport.postJson(`${config.apiBase ?? "https://graph.facebook.com/v21.0"}/${need(config.phoneId, "a phone number id")}/messages`, whatsappMessage(alert, (config.to ?? [])[0] ?? "", need(config.template, "an approved template name"), config.language ?? "en"), {authorization: `Bearer ${need(config.token, "an access token")}`}, timeoutMs)
        case "sms": {
            const sid = need(config.accountSid, "a Twilio account sid")
            const results: Delivery[] = []
            for(const to of config.to ?? []){
                results.push(await transport.postForm(`${config.apiBase ?? "https://api.twilio.com"}/2010-04-01/Accounts/${sid}/Messages.json`, {To: to, From: need(config.from, "a sending number"), Body: smsText(alert)}, {authorization: `Basic ${Buffer.from(`${sid}:${need(config.token, "an auth token")}`).toString("base64")}`}, timeoutMs))
            }
            return results.find((item)=>!item.ok) ?? results[0] ?? {ok: false, status: 0, detail: "no recipients"}
        }
    }
}
