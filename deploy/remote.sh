#!/usr/bin/env bash
set -euo pipefail
umask 022

base=/opt/xianpu-ukulele
name=xianpu-ukulele
site=/www/server/panel/vhost/nginx/ukulele.v2kx.com.conf
cert=$base/tls/live/ukulele.v2kx.com/fullchain.pem
access=$base/access.htpasswd
health=http://127.0.0.1:8765/healthz
action=$1
shift

fail() { printf '%s\n' "$*" >&2; exit 1; }

valid_release() {
    [[ $1 =~ ^[0-9]{8}-[0-9]{6}(-[0-9a-f]{6})?$ ]] || fail "Invalid release ID"
}

password_file() {
    [[ $1 =~ ^[0-9a-f]{24}$ ]] || fail "Invalid password staging ID"
    candidate=$base/private/$1
}

check_site() {
    [[ -s $site && -s $access && -s $cert ]] || fail "Nginx, site credentials, or TLS certificate missing"
    openssl x509 -checkend 0 -noout -in "$cert" >/dev/null
}

lock_site() {
    exec 9>"$base/deploy.lock"
    flock -n 9 || fail "Another deployment operation is running"
}

start_release() {
    if [[ -f $base/runtime.env ]]; then
        source "$base/runtime.env"
    fi
    local threads=${XIANPU_CPU_THREADS:-2}
    docker run -d --name "$name" --restart unless-stopped --network host --init \
        --memory "${XIANPU_DOCKER_MEMORY:-1500m}" --memory-swap "${XIANPU_DOCKER_MEMORY_SWAP:-2200m}" \
        --cpus "${XIANPU_DOCKER_CPUS:-1.5}" --cap-drop ALL --security-opt no-new-privileges \
        --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
        -e XIANPU_HOST=127.0.0.1 -e XIANPU_PORT=8765 -e OMP_NUM_THREADS="$threads" -e MKL_NUM_THREADS="$threads" \
        -e OPENBLAS_NUM_THREADS="$threads" -e NUMBA_NUM_THREADS="$threads" \
        -v "$name-data:/var/lib/xianpu/data" -v "$name-models:/var/lib/xianpu/models" \
        "$name:$target"
}

check_jobs() {
    docker exec "$name" python -c '
import json
import sys
from urllib.request import urlopen

with urlopen("http://127.0.0.1:8765/api/songs", timeout=10) as response:
    songs = json.load(response)
active = sum(any(song.get(key) in ("queued", "processing")
                 for key in ("status", "lyricsStatus")) for song in songs)
if active:
    sys.exit(f"{active} song(s) have pending jobs. Retry after they finish.")
'
}

wait_for_health() {
    local deadline=$((SECONDS + $1))
    until curl -fsS --max-time 3 "$health" >/dev/null 2>&1; do
        (( SECONDS < deadline )) || return 1
        sleep 3
    done
}

restore_after_failure() {
    local status=$?
    trap - EXIT
    if (( status == 0 )); then return; fi
    set +e
    local image
    image=$(docker inspect --format '{{.Config.Image}}' "$name" 2>/dev/null)
    if [[ $image == "$name:$target" ]]; then
        docker logs --tail 30 "$name" >&2
        docker rm -f "$name" >/dev/null
    fi
    if docker inspect --type container "$held" >/dev/null 2>&1; then
        if docker rename "$held" "$name" && docker start "$name" >/dev/null && wait_for_health 180; then
            printf 'Restored release %s\n' "$current" >&2
        else
            printf 'Automatic recovery failed. Inspect container %s or %s on the server.\n' "$name" "$held" >&2
        fi
    fi
    exit "$status"
}

activate() {
    valid_release "$target"
    docker image inspect "$name:$target" >/dev/null
    current=
    if [[ -f $base/release ]]; then
        current=$(cat "$base/release")
        valid_release "$current"
        [[ $current != "$target" ]] || fail "Release $target is already active"
    fi
    if docker inspect --type container "$name" >/dev/null 2>&1; then
        local image
        image=$(docker inspect --format '{{.Config.Image}}' "$name")
        [[ -n $current && $image == "$name:$current" ]] || fail "Running container differs from release marker"
        check_jobs
    elif [[ -n $current ]]; then
        fail "Container for current release is missing"
    fi
    held=$name-hold-$target
    trap restore_after_failure EXIT
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM
    if [[ -n $current ]]; then
        docker rename "$name" "$held"
        docker stop --time 20 "$held" >/dev/null
    fi
    if curl -s --max-time 3 "$health" >/dev/null; then
        fail "Another HTTP service is already listening at 127.0.0.1:8765"
    fi
    start_release
    local timeout=180
    if [[ -z $current ]]; then timeout=900; fi
    wait_for_health "$timeout" || fail "New release did not pass /healthz within $timeout seconds"

    if [[ -n $current ]]; then
        printf '%s\n' "$current" >"$base/.previous-release.$target"
        mv -f "$base/.previous-release.$target" "$base/previous-release"
    fi
    printf '%s\n' "$target" >"$base/.release.$target"
    mv -f "$base/.release.$target" "$base/release"
    trap - EXIT HUP INT TERM
    if [[ -n $current ]]; then
        docker rm "$held" >/dev/null || printf 'Old container is still stopped as %s\n' "$held" >&2
    fi
    printf 'Active release: %s\n' "$target"
}

case "$action" in
    preflight)
        printf 'CPU threads: %s\n' "$(nproc)"
        sed -n 's/^model name[[:space:]]*:[[:space:]]*/CPU: /p' /proc/cpuinfo | sort -u
        free -h
        for tool in docker curl openssl flock; do
            command -v "$tool" || fail "Missing server dependency: $tool"
        done
        docker_root=$(docker info --format '{{.DockerRootDir}}')
        df -h /opt "$docker_root"
        docker version --format 'Docker server: {{.Server.Version}}'
        ;;
    check)
        check_site
        docker inspect --type container --format 'Image={{.Config.Image}} Status={{.State.Status}}' "$name"
        curl -fsS --max-time 5 "$health"
        printf '\n'
        openssl x509 -enddate -noout -in "$cert"
        ;;
    stage)
        check_site
        valid_release "$1"
        mkdir -p "$base/releases"
        mkdir "$base/releases/$1"
        ;;
    deploy)
        check_site
        valid_release "$1"
        lock_site
        target=$1
        cd "$base/releases/$target"
        tar -xzf source.tar.gz
        build_args=()
        if [[ -n $2 ]]; then build_args+=(--build-arg "XIANPU_BASE_IMAGE=$2"); fi
        DOCKER_BUILDKIT=1 docker build "${build_args[@]}" -t "$name:$target" . 2>&1 | tee build.log
        activate
        ;;
    rollback)
        check_site
        lock_site
        [[ -s $base/previous-release ]] || fail "No previous release recorded on this server"
        target=$(cat "$base/previous-release")
        activate
        ;;
    stage-password)
        check_site
        password_file "$1"
        install -d -m 700 "$base/private"
        ( umask 077; set -o noclobber; : >"$candidate" )
        ;;
    site-password)
        check_site
        lock_site
        password_file "$1"
        [[ $2 =~ ^[a-zA-Z0-9_.-]+$ ]] || fail "Invalid site username"
        incoming=$(cat "$candidate")
        [[ ${incoming%%:*} == "$2" && ${incoming#*:} =~ ^\$2y\$[0-9]{2}\$[./A-Za-z0-9]{53}$ ]] || fail "Invalid password record"
        replacement=$(mktemp "$base/private/access.XXXXXXXX")
        trap 'rm -f "$replacement"' EXIT
        awk -F: -v user="$2" '$1 != user' "$access" >"$replacement"
        printf '%s\n' "$incoming" >>"$replacement"
        chown --reference="$access" "$replacement"
        chmod --reference="$access" "$replacement"
        mv -f "$replacement" "$access"
        printf 'Website password record updated for %s\n' "$2"
        ;;
    discard-password)
        password_file "$1"
        rm -f "$candidate"
        ;;
    *)
        fail "Unknown deployment action: $action"
        ;;
esac
