#!/bin/bash
# Leave a private background session on this machine. No remote connections.
set -euo pipefail
cd "$(dirname "$0")/../.."
session=(tmux -L youtick-direct)
state() {
    "${session[@]}" display-message -p -t youtick '#{pane_dead}' 2>/dev/null || true
}
case "${1:-status}" in
    start)
        if [[ "$(state)" == 0 ]]; then
            echo "Already running. Open http://localhost:3000/studio"
            exit 0
        fi
        command -v ffmpeg >/dev/null
        command -v node >/dev/null
        command -v tmux >/dev/null
        command=(env -i "HOME=$HOME" "PATH=$PATH" "LANG=en_US.UTF-8" NEXT_TELEMETRY_DISABLED=1 WRANGLER_SEND_METRICS=false node scripts/local-testnet/start.mjs)
        if [[ "$(state)" == 1 ]]; then
            "${session[@]}" respawn-pane -t youtick -c "$PWD" "${command[@]}"
        else
            "${session[@]}" new-session -d -s youtick -c "$PWD" "${command[@]}"
        fi
        "${session[@]}" set-option -w -t youtick remain-on-exit on
        echo "Starting a new local sandbox. The first build may take a minute."
        for i in {1..150}; do
            if [[ "$(state)" == 1 ]]; then
                echo "Local startup failed. Inspect the youtick-direct tmux session." >&2
                exit 1
            fi
            if curl --noproxy '*' -fs --max-time 2 http://localhost:3000/studio >/dev/null; then
                echo "Open http://localhost:3000/studio"
                exit 0
            fi
            sleep 1
        done
        echo "The app has not reported ready yet." >&2
        exit 1
        ;;
    status)
        if [[ "$(state)" != 0 ]]; then
            echo "The local sandbox is stopped."
            exit 1
        fi
        curl --noproxy '*' -fsS --max-time 5 http://localhost:3000/__local/health
        echo
        ;;
    stop)
        if [[ "$(state)" == 0 ]]; then
            "${session[@]}" send-keys -t youtick C-c
            for i in {1..25}; do
                [[ "$(state)" != 0 ]] && break
                sleep 1
            done
            if [[ "$(state)" == 0 ]]; then
                echo "Shutdown is still in progress." >&2
                exit 1
            fi
        fi
        echo "The local sandbox is stopped."
        ;;
    *) echo "Usage: bash scripts/local-testnet/control.sh [start|status|stop]" >&2; exit 2 ;;
esac
