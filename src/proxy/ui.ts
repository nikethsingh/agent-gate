const style = `
:root{color-scheme: light dark; --bg: #f7f7f5; --panel: #ffffff; --ink: #1d1d1b; --muted: #6b6b66; --line: #e3e2dc; --accent: #2f5bd3; --warn: #b26a00; --stop: #b3261e; --ok: #2e7d32}
@media (prefers-color-scheme: dark){:root{--bg: #161615; --panel: #1f1f1d; --ink: #ecebe6; --muted: #a3a29b; --line: #34332f; --accent: #8fb0ff; --warn: #f0b45a; --stop: #ff8a80; --ok: #8bd18f}}
*{box-sizing: border-box}
body{margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif}
header{display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; padding: 16px 24px; border-bottom: 1px solid var(--line); background: var(--panel)}
h1{font-size: 18px; margin: 0}
h2{font-size: 15px; margin: 0 0 10px}
main{max-width: 1180px; margin: 0 auto; padding: 20px 24px 48px; display: grid; gap: 18px}
section{background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px 18px}
.row{display: flex; flex-wrap: wrap; gap: 10px; align-items: center}
.muted{color: var(--muted)}
.note{color: var(--muted); font-size: 13px; margin: 0 0 10px}
input, select, button{font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 5px 8px}
input[type=number]{width: 140px}
button{cursor: pointer; background: var(--accent); border-color: var(--accent); color: #fff}
button.plain{background: transparent; color: var(--accent)}
button:disabled{opacity: .5; cursor: default}
table{width: 100%; border-collapse: collapse; font-size: 13px}
th, td{text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top}
th{color: var(--muted); font-weight: 600}
td.num{font-variant-numeric: tabular-nums}
.grid{display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px}
.scope{border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px}
.scope h3{font-size: 13px; margin: 0 0 8px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted)}
.field{display: flex; justify-content: space-between; align-items: center; gap: 8px; margin: 4px 0}
.field label{font-size: 13px}
.badge{display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 12px; border: 1px solid currentColor}
.stop{color: var(--stop)}
.warn{color: var(--warn)}
.ok{color: var(--ok)}
#status{min-height: 20px}
code{font-size: 12px}
`

const script = `
const fields = {
    run: ["model_calls", "wall_clock_s", "idle_timeout_s", "total_tokens", "input_tokens", "output_tokens", "tool_calls", "spend_usd"],
    call: ["max_input_tokens", "max_output_tokens", "max_duration_s"],
    session: ["window_s", "model_calls", "total_tokens", "input_tokens", "output_tokens", "spend_usd"],
    agent: ["window_s", "model_calls", "total_tokens", "input_tokens", "output_tokens", "spend_usd"]
}
const required = {run: ["model_calls", "wall_clock_s", "total_tokens", "tool_calls", "spend_usd"], session: ["window_s", "model_calls", "spend_usd"], agent: ["window_s", "spend_usd"], call: []}
const tokenBox = document.getElementById("token")
const statusLine = document.getElementById("status")
let current = null
let timer = null

const el = (tag, attrs, text)=>{
    const node = document.createElement(tag)
    for(const [key, value] of Object.entries(attrs || {})){
        node.setAttribute(key, value)
    }
    if(text !== undefined && text !== null){
        node.textContent = String(text)
    }
    return node
}

const say = (text, kind)=>{
    statusLine.textContent = text
    statusLine.className = kind || "muted"
}

const call = async (path, method, body)=>{
    const token = tokenBox.value.trim()
    const res = await fetch(path, {method: method || "GET", headers: {"content-type": "application/json", "x-agent-gate-admin-token": token}, body: body === undefined ? undefined : JSON.stringify(body)})
    const data = await res.json().catch(()=>({}))
    if(!res.ok){
        throw new Error((data.error && data.error.message) || ("HTTP " + res.status))
    }
    return data
}

const renderLimits = (data)=>{
    current = data
    const holder = document.getElementById("scopes")
    holder.replaceChildren()
    for(const scope of Object.keys(fields)){
        const box = el("div", {class: "scope"})
        box.append(el("h3", {}, scope === "call" ? "Per call" : scope === "run" ? "Per run" : scope === "session" ? "Per session window" : "Per agent window"))
        for(const name of fields[scope]){
            const value = data.caps[scope] ? data.caps[scope][name] : undefined
            const line = el("div", {class: "field"})
            const id = "f-" + scope + "-" + name
            line.append(el("label", {for: id}, name))
            const input = el("input", {type: "number", id, min: "0", step: "any", placeholder: required[scope].includes(name) ? "" : "off"})
            input.value = value === undefined ? "" : String(value)
            input.dataset.scope = scope
            input.dataset.name = name
            input.dataset.before = input.value
            line.append(input)
            box.append(line)
        }
        holder.append(box)
    }
    document.getElementById("shadow").checked = Boolean(data.shadow)
    document.getElementById("loops").value = data.actions.exact_loop.triggered
    const agents = document.getElementById("agents")
    agents.replaceChildren()
    const names = Object.keys(data.agents || {})
    if(names.length === 0){
        agents.append(el("p", {class: "note"}, "No agent has its own limits yet."))
    }else{
        const table = el("table")
        const head = el("tr")
        ;["agent", "run", "call", "agent window", "actions"].forEach((text)=>head.append(el("th", {}, text)))
        table.append(head)
        for(const name of names){
            const entry = data.agents[name]
            const tr = el("tr")
            tr.append(el("td", {}, name))
            tr.append(el("td", {}, JSON.stringify((entry.caps || {}).run || {})))
            tr.append(el("td", {}, JSON.stringify((entry.caps || {}).call || {})))
            tr.append(el("td", {}, JSON.stringify((entry.caps || {}).agent || {})))
            tr.append(el("td", {}, JSON.stringify(entry.actions || {})))
            table.append(tr)
        }
        agents.append(table)
    }
    const changes = document.getElementById("changes")
    changes.textContent = data.changes && data.changes.length ? data.changes.length + " change(s) made here since the proxy started. They last until it stops; put lasting ones in the policy file." : "No changes made here since the proxy started."
}

const renderDenied = (list)=>{
    const holder = document.getElementById("denied")
    holder.replaceChildren()
    if(list.length === 0){
        holder.append(el("p", {class: "note"}, "Nothing is stopped right now."))
        return
    }
    const table = el("table")
    const head = el("tr")
    ;["scope", "key", "why", "since (UTC)", "expires (UTC)", ""].forEach((text)=>head.append(el("th", {}, text)))
    table.append(head)
    for(const item of list){
        const tr = el("tr")
        tr.append(el("td", {}, item.scope))
        tr.append(el("td", {}, item.key))
        tr.append(el("td", {}, item.detector + " · " + item.signal + ": " + item.summary))
        tr.append(el("td", {}, new Date(item.since).toISOString()))
        tr.append(el("td", {}, new Date(item.expiresAt).toISOString()))
        const cell = el("td")
        const button = el("button", {type: "button"}, "Clear")
        button.addEventListener("click", async ()=>{
            button.disabled = true
            try{
                await call("/agent-gate/clear", "POST", {key: item.scope + ":" + item.key})
                say("Cleared " + item.scope + " " + item.key, "ok")
                await refresh()
            }catch(error){
                say(error.message, "stop")
                button.disabled = false
            }
        })
        cell.append(button)
        tr.append(cell)
        table.append(tr)
    }
    holder.append(table)
}

const renderEvents = (list)=>{
    const holder = document.getElementById("events")
    holder.replaceChildren()
    if(list.length === 0){
        holder.append(el("p", {class: "note"}, "No warnings or stops since the proxy started."))
        return
    }
    const table = el("table")
    const head = el("tr")
    ;["time (UTC)", "what", "agent", "run or key", "first seen (UTC)", "seconds since", "detail"].forEach((text)=>head.append(el("th", {}, text)))
    table.append(head)
    for(const item of list.slice(0, 100)){
        const tr = el("tr")
        tr.append(el("td", {}, item.time || ""))
        const what = el("td")
        if(item.type === "verdict"){
            const kind = item.action === "stop" ? "stop" : item.would_stop ? "stop" : "warn"
            what.append(el("span", {class: "badge " + kind}, item.would_stop ? "would stop" : item.action))
            what.append(document.createTextNode(" " + item.detector + " · " + item.signal + (item.degraded ? " (guess, warn only)" : "")))
        }else{
            what.append(el("span", {class: "badge ok"}, item.action))
        }
        tr.append(what)
        tr.append(el("td", {}, item.agent || ""))
        tr.append(el("td", {}, item.run || item.key || ""))
        tr.append(el("td", {}, item.first_seen || ""))
        tr.append(el("td", {class: "num"}, item.seconds_to_this === undefined ? "" : item.seconds_to_this))
        tr.append(el("td", {}, item.summary || JSON.stringify(item.patch || item.cleared || "")))
        table.append(tr)
    }
    holder.append(table)
}

const refresh = async ()=>{
    if(!tokenBox.value.trim()){
        say("Enter the admin token (AGENT_GATE_ADMIN_TOKEN) to load the limits.", "muted")
        return
    }
    try{
        const [limits, denied, events] = await Promise.all([call("/agent-gate/limits"), call("/agent-gate/denied"), call("/agent-gate/events")])
        if(!document.activeElement || document.activeElement.tagName !== "INPUT" || document.activeElement.id === "token"){
            renderLimits(limits)
        }
        renderDenied(denied.denied)
        renderEvents(events.events)
        say("Updated " + new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC", "muted")
    }catch(error){
        say(error.message, "stop")
    }
}

document.getElementById("connect").addEventListener("click", ()=>{
    sessionStorage.setItem("agentGateToken", tokenBox.value.trim())
    refresh()
    clearInterval(timer)
    timer = setInterval(refresh, 5000)
})

document.getElementById("save").addEventListener("click", async ()=>{
    const caps = {}
    for(const input of document.querySelectorAll("#scopes input")){
        if(input.value === input.dataset.before){
            continue
        }
        const scope = input.dataset.scope
        caps[scope] = caps[scope] || {}
        caps[scope][input.dataset.name] = input.value === "" ? null : Number(input.value)
    }
    const patch = {}
    if(Object.keys(caps).length){
        patch.caps = caps
    }
    if(document.getElementById("shadow").checked !== Boolean(current && current.shadow)){
        patch.shadow = document.getElementById("shadow").checked
    }
    if(current && document.getElementById("loops").value !== current.actions.exact_loop.triggered){
        patch.actions = {exact_loop: {triggered: document.getElementById("loops").value}}
    }
    if(Object.keys(patch).length === 0){
        say("Nothing changed.", "muted")
        return
    }
    try{
        renderLimits(await call("/agent-gate/limits", "PUT", patch))
        say("Saved. The next call uses the new limits.", "ok")
        refresh()
    }catch(error){
        say(error.message, "stop")
    }
})

document.getElementById("agent-save").addEventListener("click", async ()=>{
    const agent = document.getElementById("agent-name").value.trim()
    const scope = document.getElementById("agent-scope").value
    const name = document.getElementById("agent-field").value
    const raw = document.getElementById("agent-value").value.trim()
    if(!agent || !raw){
        say("Give an agent name and a value (or off).", "warn")
        return
    }
    const value = raw === "off" ? null : Number(raw)
    try{
        renderLimits(await call("/agent-gate/limits", "PUT", {agent, caps: {[scope]: {[name]: value}}}))
        say("Saved for agent " + agent + ".", "ok")
        refresh()
    }catch(error){
        say(error.message, "stop")
    }
})

const fillAgentFields = ()=>{
    const scope = document.getElementById("agent-scope").value
    const select = document.getElementById("agent-field")
    select.replaceChildren()
    for(const name of fields[scope]){
        select.append(el("option", {value: name}, name))
    }
}
document.getElementById("agent-scope").addEventListener("change", fillAgentFields)
fillAgentFields()

tokenBox.value = sessionStorage.getItem("agentGateToken") || ""
if(tokenBox.value){
    document.getElementById("connect").click()
}else{
    refresh()
}
`

export const limitsPage = (adminOn: boolean)=>`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Gate · limits</title>
<style>${style}</style>
</head>
<body>
<header>
<div><h1>Agent Gate</h1><div class="muted">Limits, stopped runs and recent warnings. Times are UTC.</div></div>
<div class="row"><label for="token" class="muted">Admin token</label><input id="token" type="password" autocomplete="off" size="28"><button id="connect" type="button">Connect</button></div>
</header>
<main>
${adminOn ? "" : "<section><strong class=\"stop\">Admin endpoints are off.</strong> <span class=\"muted\">Start the proxy with AGENT_GATE_ADMIN_TOKEN set to use this page.</span></section>"}
<div id="status" class="muted"></div>
<section>
<h2>Limits</h2>
<p class="note">Changes apply to the next call. Leave an optional field empty to turn it off. <span id="changes"></span></p>
<div id="scopes" class="grid"></div>
<div class="row" style="margin-top:14px">
<label><input id="shadow" type="checkbox"> Shadow mode (warn instead of stopping)</label>
<label>Exact loop past its threshold: <select id="loops"><option value="observe">observe</option><option value="warn">warn</option><option value="stop">stop</option></select></label>
<button id="save" type="button">Save limits</button>
</div>
</section>
<section>
<h2>One agent's limits</h2>
<p class="note">Limits for one agent, named by x-agent-gate-agent, /k/&lt;name&gt; or a client profile. Type off to remove one.</p>
<div class="row">
<input id="agent-name" placeholder="agent name">
<select id="agent-scope"><option value="run">run</option><option value="call">call</option><option value="agent">agent window</option></select>
<select id="agent-field"></select>
<input id="agent-value" placeholder="value or off" size="12">
<button id="agent-save" type="button">Save for agent</button>
</div>
<div id="agents" style="margin-top:12px"></div>
</section>
<section>
<h2>Stopped now</h2>
<div id="denied"></div>
</section>
<section>
<h2>Recent warnings, stops and changes</h2>
<div id="events"></div>
</section>
</main>
<script>${script}</script>
</body>
</html>
`
