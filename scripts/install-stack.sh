#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
stack="$here/observability/stack"
project="agent-gate-stack"
home="${AGENT_GATE_HOME:-$HOME/.agent-gate}/stack"
target="${AGENT_GATE_TARGET:-host.docker.internal:8787}"
grafana_port="${AGENT_GATE_GRAFANA_PORT:-3000}"
prometheus_port="${AGENT_GATE_PROMETHEUS_PORT:-9090}"
action="up"
assume_yes="no"

usage(){
    cat <<'TEXT'
Starts Prometheus and Grafana in Docker, wired to Agent Gate's /agent-gate/metrics,
with the Agent Gate dashboard already loaded. Both listen on 127.0.0.1 only.

  scripts/install-stack.sh                 install and start (safe to run again)
  scripts/install-stack.sh --status        health of each part
  scripts/install-stack.sh --down          stop, keep the data
  scripts/install-stack.sh --reset         stop and delete the stored data (asks first; --yes skips)
  scripts/install-stack.sh --target H:P    where Prometheus finds the proxy (default host.docker.internal:8787)

Environment: AGENT_GATE_GRAFANA_PORT (3000), AGENT_GATE_PROMETHEUS_PORT (9090),
AGENT_GATE_TARGET, AGENT_GATE_RETENTION (15d), AGENT_GATE_HOME (~/.agent-gate).
If AGENT_GATE_TOKEN is set, Prometheus sends it, since the proxy then asks for it on /agent-gate/metrics.
Data, the generated Prometheus config and the Grafana admin password live in ~/.agent-gate/stack,
readable only by you; the containers run as your user.
TEXT
}

while [ $# -gt 0 ]; do
    case "$1" in
        --status) action="status" ;;
        --down) action="down" ;;
        --reset) action="reset" ;;
        --yes) assume_yes="yes" ;;
        --target) shift; target="${1:?--target needs host:port}" ;;
        -h|--help) usage; exit 0 ;;
        *) echo "error=> unknown option $1"; usage; exit 1 ;;
    esac
    shift
done

if ! command -v docker >/dev/null 2>&1; then
    echo "error=> Docker is not installed. Install Docker Desktop (macOS, Windows) or Docker Engine (Linux) and run this again"
    exit 1
fi
if ! docker info >/dev/null 2>&1; then
    echo "error=> Docker is installed but not running. Start it and run this again"
    exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
    echo "error=> docker compose is missing. Install the Docker Compose plugin and run this again"
    exit 1
fi

case "$target" in
    *[!A-Za-z0-9.:_\[\]-]*|"")
        echo "error=> --target must be host:port, such as host.docker.internal:8787"
        exit 1
        ;;
esac

(umask 077; mkdir -p "$home/config" "$home/prometheus-data" "$home/grafana-data")
export AGENT_GATE_STACK_HOME="$home"
export AGENT_GATE_UID="$(id -u)"
export AGENT_GATE_GID="$(id -g)"
export AGENT_GATE_GRAFANA_PORT="$grafana_port"
export AGENT_GATE_PROMETHEUS_PORT="$prometheus_port"

compose(){
    docker compose --project-name "$project" --project-directory "$stack" -f "$stack/compose.yaml" "$@"
}

running(){
    [ -n "$(compose ps --status running --quiet 2>/dev/null)" ]
}

port_busy(){
    if command -v lsof >/dev/null 2>&1; then
        lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
    else
        (exec 3<>"/dev/tcp/127.0.0.1/$1") >/dev/null 2>&1
    fi
}

wait_for(){
    local url="$1" name="$2"
    for _ in $(seq 1 60); do
        if curl -fsS "$url" >/dev/null 2>&1; then
            return 0
        fi
        sleep 1
    done
    echo "error=> $name did not become ready at $url. See: docker compose -p $project logs"
    return 1
}

target_health(){
    curl -fsS "http://127.0.0.1:$prometheus_port/api/v1/targets" 2>/dev/null | node -e '
let text = ""
process.stdin.on("data", (chunk)=>{ text += chunk })
process.stdin.on("end", ()=>{
    try{
        const data = JSON.parse(text)
        const target = (data.data.activeTargets || []).find((item)=>item.labels.job === "agent-gate")
        if(!target){ console.log("unknown"); return }
        console.log(target.health + (target.lastError ? " (" + target.lastError + ")" : ""))
    }catch(error){
        console.log("unknown")
    }
})'
}

status(){
    compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}\t{{.Ports}}' || true
    if curl -fsS "http://127.0.0.1:$grafana_port/api/health" >/dev/null 2>&1; then
        echo "grafana=> up at http://127.0.0.1:$grafana_port"
    else
        echo "grafana=> not answering on port $grafana_port"
    fi
    if curl -fsS "http://127.0.0.1:$prometheus_port/-/ready" >/dev/null 2>&1; then
        echo "prometheus=> up at http://127.0.0.1:$prometheus_port"
        echo "agent gate scrape=> $(target_health)"
    else
        echo "prometheus=> not answering on port $prometheus_port"
    fi
}

case "$action" in
    status)
        status
        exit 0
        ;;
    down)
        compose down
        echo "stopped=> data kept in Docker volumes; run scripts/install-stack.sh to start again"
        exit 0
        ;;
    reset)
        if [ "$assume_yes" != "yes" ]; then
            printf "This deletes the stored Prometheus and Grafana data in %s. Type yes to continue: " "$home"
            read -r answer
            if [ "$answer" != "yes" ]; then
                echo "kept=> nothing was deleted"
                exit 0
            fi
        fi
        compose down --volumes
        rm -rf "$home/prometheus-data" "$home/grafana-data"
        echo "reset=> containers stopped and data deleted; the Grafana password in $home/config was kept"
        exit 0
        ;;
esac

if ! running; then
    for port in "$grafana_port" "$prometheus_port"; do
        if port_busy "$port"; then
            echo "error=> port $port is already in use. Pick another with AGENT_GATE_GRAFANA_PORT or AGENT_GATE_PROMETHEUS_PORT"
            exit 1
        fi
    done
fi

password="$home/config/grafana-admin-password"
if [ ! -s "$password" ] && [ -s "$home/grafana-admin-password" ]; then
    (umask 077; cp "$home/grafana-admin-password" "$password")
    rm -f "$home/grafana-admin-password"
fi
if [ ! -s "$password" ]; then
    (
        umask 077
        if command -v openssl >/dev/null 2>&1; then
            openssl rand -hex 16 > "$password"
        else
            head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$password"
        fi
    )
fi
chmod 600 "$password"

if [ -n "${AGENT_GATE_TOKEN:-}" ]; then
    (umask 077; printf "%s" "$AGENT_GATE_TOKEN" > "$home/config/agent-gate-token")
else
    rm -f "$home/config/agent-gate-token"
fi
(
    umask 077
    {
        printf 'global:\n  scrape_interval: 10s\n  evaluation_interval: 10s\n\n'
        printf 'scrape_configs:\n  - job_name: agent-gate\n    metrics_path: /agent-gate/metrics\n'
        printf '    scrape_protocols: [OpenMetricsText1.0.0, PrometheusText0.0.4]\n'
        if [ -n "${AGENT_GATE_TOKEN:-}" ]; then
            printf '    authorization:\n      type: Bearer\n      credentials_file: /etc/agent-gate/agent-gate-token\n'
        fi
        printf '    static_configs:\n      - targets: ["%s"]\n' "$target"
    } > "$home/config/prometheus.yml.next"
    mv "$home/config/prometheus.yml.next" "$home/config/prometheus.yml"
)

compose up -d --remove-orphans
wait_for "http://127.0.0.1:$prometheus_port/-/ready" "Prometheus"
curl -fsS -X POST "http://127.0.0.1:$prometheus_port/-/reload" >/dev/null 2>&1 || true
wait_for "http://127.0.0.1:$grafana_port/api/health" "Grafana"

echo "dashboard=> http://127.0.0.1:$grafana_port/d/agent-gate/agent-gate"
echo "prometheus=> http://127.0.0.1:$prometheus_port"
echo "grafana admin=> user admin, password in $password (viewing needs no login)"
sleep 12
health="$(target_health)"
echo "agent gate scrape=> $health"
case "$health" in
    up*) ;;
    *)
        echo "note=> Prometheus cannot reach the proxy at $target yet. Start it (agent-gate proxy ... --port 8787). On Linux, start the proxy with --host 0.0.0.0 and AGENT_GATE_TOKEN set (export the same AGENT_GATE_TOKEN before running this script), or pass --target with an address the containers can reach"
        ;;
esac
