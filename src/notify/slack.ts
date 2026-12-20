import type {Alert} from "./alert.ts"

const icon: Record<string, string> = {critical: ":rotating_light:", warning: ":warning:", info: ":information_source:"}

const verb = (alert: Alert)=>{
    if(alert.detector === "agent_gate_fail_open"){
        return "is forwarding calls unjudged"
    }
    if(alert.detector === "agent_gate_slow_decision"){
        return "is judging calls slowly"
    }
    if(alert.action === "stop"){
        return `stopped ${alert.scope} \`${alert.key}\``
    }
    return `warns about ${alert.scope} \`${alert.key}\``
}

const escape = (text: string)=>text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

export const slackMessage = (alert: Alert)=>{
    const lines = [
        `${icon[alert.severity] ?? ""} *Agent Gate ${verb(alert)}*`,
        escape(alert.summary)
    ]
    if(!alert.detector.startsWith("agent_gate_")){
        lines.push(`Detector \`${alert.detector}\` (${alert.level}), agent \`${alert.agent}\`, run \`${alert.run_id}\`${alert.session_id ? `, session \`${alert.session_id}\`` : ""}`)
        lines.push(`Spent $${alert.cost_usd.toFixed(2)} over ${alert.duration_s}s, ${alert.evidence.model_calls ?? "?"} model calls`)
        if(alert.degraded){
            lines.push(`Degraded verdict, capped at warn. Missing: ${alert.missing.join(", ")}`)
        }
        if(alert.evidence.first_bad_step){
            lines.push(`First bad step \`${alert.evidence.first_bad_step}\``)
        }
    }
    lines.push(`Suggested fix: ${escape(alert.suggested_fix)}`)
    if(alert.clear_command){
        lines.push(alert.clear_command.includes("`") ? `Unblock: ${escape(alert.clear_command)}` : `Unblock: \`${escape(alert.clear_command)}\``)
    }
    if(alert.links.trace){
        lines.push(`<${alert.links.trace}|View trace>`)
    }
    return {text: lines.join("\n")}
}
