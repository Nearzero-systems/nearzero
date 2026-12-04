#!/usr/bin/env bash
#
# Nearzero uninstaller (spec 03 3.3). Removes Nearzero and everything it deployed on this server.
#
#   curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash
#   curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash -s -- --yes     (no question)
#   curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash -s -- --remove-0.1.x
#                                                     (removes Nearzero 0.1.x without its question)
#   curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash -s -- --keep-servers
#                                     (leaves Nearzero on the servers it manages, spec 32.10)
#   NEARZERO_UNINSTALL_YES=true works like --yes.
#
# Nearzero's folder is /opt/nearzero, or the one the installed nearzero command names when it was
# installed with NEARZERO_INSTALL_DIR (or INSTALL_DIR); either setting names it here too.
#
# Of Nearzero 1.0 it removes everything 1.0 created and only that (spec 32.10): containers,
# volumes (data included), networks and images carrying the label dev.nearzero.edition=1 (or
# belonging to its Compose project, nearzero1); the networks of the Compose stacks it deployed,
# found by their projects (named by its labelled containers and volumes, and by the stack folders
# in its runner's work folder); the images the installer downloaded and those the runner
# recorded bringing onto the server (buildpacks' images, and the images Compose stacks pulled or
# built that weren't there before); the build cache records the runner recorded its
# builds making, and Railpack's builder; its files, its command and the runner. On the Nearzero
# host and on servers set up from it alike. Database dumps made with `nearzero backup-db` are
# kept, and the last lines say where. Anything else is left alone.
#
# On the Nearzero host it first lists the servers Nearzero manages whose runner is connected and
# asks to remove Nearzero from them too (--yes says yes; --keep-servers skips it). Each runner
# then tears down what Nearzero created on its server (the runner command server.uninstall) and
# the uninstaller waits for each result. A server that is offline or fails is named with the one
# command to run on it: this uninstaller.
#
# It stops before removing anything when Docker is installed but not running (Nearzero's
# containers would come back when it starts), or when a move from 0.1.x isn't finalized, and
# says what to run.
#
# Nearzero 0.1.x on the server (spec 32.8; moving it to 1.0 isn't available) is read from the
# server, never guessed: the containers of its control plane, its Swarm services, its apps'
# Compose projects, its networks, the volumes those used, and its folders and command when they
# are 0.1.x's. It names them and asks before removing them, since that deletes 0.1.x's data and
# apps; --remove-0.1.x removes them without the question, and --yes alone never does. Then it
# goes on to 1.0 as above, if 1.0 is on the server too.
#
# Nothing runs until the last line calls main, so a download cut short runs nothing.

set -o pipefail

NZU_COMMAND_URL="curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash"
NZU_INSTALL_COMMAND="curl -fsSL https://cdn.nearzero.dev/install.sh | sudo bash"
NZU_DEFAULT_DIR="/opt/nearzero"
NZU_DIR="$NZU_DEFAULT_DIR"
NZU_ETC="/etc/nearzero"
NZU_BIN="/usr/local/bin/nearzero"
# The installer's link for sudo's secure_path (RHEL, Amazon Linux).
NZU_BIN_LINK="/usr/bin/nearzero"
NZU_RUNNER_BIN="/usr/local/bin/nearzero-runner"
# What server setup puts on a server besides /etc/nearzero (apps/control/src/server-setup).
NZU_RUNNER_STATE_DIR="/var/lib/nearzero-runner"
NZU_SETUP_DIR="/var/lib/nearzero"
NZU_LIB_DIR="/usr/local/lib/nearzero"
NZU_RUNNER_LOG="/var/log/nearzero-runner.log"
NZU_RUNNER_PID="/run/nearzero-runner.pid"
# Where database dumps in $NZU_DIR are kept (spec 03 3.3: back up first, then uninstall).
NZU_KEEP_DIR="/var/backups/nearzero"
# Nearzero 0.1.x's own names on a server (spec 32.8): its control plane's Compose project and
# the containers it runs by name, and its networks (the apps' shared network and the router's).
# Its apps' Compose projects work in folders under $NZU_ETC/compose/.
NZU_LEGACY_PROJECT="nearzero"
NZU_LEGACY_CONTAINER_NAMES="nearzero-traefik nearzero-docker-proxy nearzero-monitoring nearzero-dns nearzero-postgres nearzero-redis"
NZU_LEGACY_NETWORK_NAMES="nearzero-network nearzero-traefik-control"
# 1.0's own label and project (spec 29.5 "No shared names with 0.1.x"): a 0.1.x install's things
# on the same server never carry them.
NZU_LABEL="dev.nearzero.edition=1"
NZU_PROJECT_LABEL="com.docker.compose.project=nearzero1"
# The buildx builder Railpack builds use (its BuildKit container and cache carry the label).
NZU_BUILDER="nearzero-railpack"
# The control plane's container, which lists the servers and asks their runners (spec 32.10).
NZU_CONTROL="nearzero-control"
NZU_MARK_OK="✓"

nzu_say() { printf '%s\n' "$*"; }

# Whether a folder holds Nearzero's files: a settings file with Nearzero's settings, or 1.0's
# compose file. Only such a folder is ever deleted in place of /opt/nearzero (B2-26).
nzu_nearzero_folder() {
  grep -q '^NEARZERO_[A-Z0-9_]*=' "$1/.env" 2>/dev/null && return 0
  grep -qx 'name: nearzero1' "$1/compose.yml" 2>/dev/null
}

# The install folder: NEARZERO_INSTALL_DIR or INSTALL_DIR when given, else the folder the
# installed command was written for (its NZC_DIR line), else /opt/nearzero.
nzu_choose_dir() {
  local dir="${NEARZERO_INSTALL_DIR:-${INSTALL_DIR:-}}" given=1
  if [ -z "$dir" ]; then
    given=0
    dir=$(sed -n 's/^NZC_DIR="\${NEARZERO_INSTALL_DIR:-\(\/[^"}]*\)}"$/\1/p' "$NZU_BIN" 2>/dev/null | head -n 1)
  fi
  [ -n "$dir" ] || return 0
  while [ "${#dir}" -gt 1 ] && [ "${dir%/}" != "$dir" ]; do dir="${dir%/}"; done
  local plain=1
  case "$dir/" in
    /[!/]*) ;;
    *) plain=0 ;;
  esac
  case "$dir/" in
    */./* | */../* | *//* | *[!A-Za-z0-9._/-]*) plain=0 ;;
  esac
  if [ "$plain" = 1 ] && { [ ! -e "$dir" ] || nzu_nearzero_folder "$dir"; }; then
    NZU_DIR="$dir"
    return 0
  fi
  [ "$given" = 1 ] || return 0
  [ "$plain" = 1 ] || nzu_die "NEARZERO_INSTALL_DIR must be a plain absolute folder path such as $NZU_DIR, so nothing was removed."
  nzu_die "NEARZERO_INSTALL_DIR names $dir, which doesn't hold Nearzero's files (.env or compose.yml), so nothing was removed." \
    "Name the folder Nearzero was installed in, or leave the setting out."
}

nzu_die() {
  local line
  for line in "$@"; do printf '%s\n' "$line" >&2; done
  exit 1
}

nzu_has() { command -v "$1" >/dev/null 2>&1; }

nzu_docker() { nzu_has docker && docker info >/dev/null 2>&1; }

# IDs of Docker objects of one kind with Nearzero's label or in its Compose project.
nzu_ids() {
  local kind="$1"
  case "$kind" in
    container)
      {
        docker ps -aq --filter "label=$NZU_LABEL"
        docker ps -aq --filter "label=$NZU_PROJECT_LABEL"
      } 2>/dev/null | sort -u
      ;;
    volume)
      {
        docker volume ls -q --filter "label=$NZU_LABEL"
        docker volume ls -q --filter "label=$NZU_PROJECT_LABEL"
      } 2>/dev/null | sort -u
      ;;
    network)
      {
        docker network ls -q --filter "label=$NZU_LABEL"
        docker network ls -q --filter "label=$NZU_PROJECT_LABEL"
      } 2>/dev/null | sort -u
      ;;
    image)
      docker image ls -q --filter "label=$NZU_LABEL" 2>/dev/null | sort -u
      ;;
  esac
}

nzu_anything_installed() {
  local path
  for path in "$NZU_DIR" "$NZU_ETC" "$NZU_BIN" "$NZU_RUNNER_BIN" "$NZU_RUNNER_STATE_DIR" "$NZU_LIB_DIR"; do
    [ -e "$path" ] && return 0
  done
  if nzu_docker; then
    [ -n "$(nzu_ids container)$(nzu_ids volume)$(nzu_ids network)" ] && return 0
  fi
  return 1
}

nzu_confirm() {
  local answer nothing="nothing was removed"
  [ "$NZU_LEGACY_REMOVED" = 1 ] && nothing="Nearzero 1.0 wasn't removed"
  if ! (exec 3</dev/tty) 2>/dev/null; then
    nzu_die "No terminal to confirm on, so $nothing." \
      "To remove Nearzero without the question, run: $NZU_COMMAND_URL -s -- --yes"
  fi
  printf '%s\n' \
    "This deletes Nearzero and everything it deployed on this server, data included: the control" \
    "plane and its database, the router, monitoring and DNS, every app, Compose project and" \
    "database with their volumes and data, the images it pulled or built, its build cache, and" \
    "$NZU_DIR. This cannot be undone." \
    "To keep a copy of Nearzero's database, answer N and run first: sudo nearzero backup-db" >/dev/tty
  printf 'Remove Nearzero? [y/N] ' >/dev/tty
  IFS= read -r answer </dev/tty || answer=""
  case "$answer" in
    y | Y | yes | Yes | YES) return 0 ;;
  esac
  if [ "$NZU_LEGACY_REMOVED" = 1 ]; then nzu_say "Nearzero 1.0 wasn't removed."; else nzu_say "Nothing was removed."; fi
  exit 1
}

# A move from 0.1.x that isn't finalized (spec 29.5): its state word, or nothing. After
# `migrate rollback` (rolled-back) the server runs 0.1.x again, which is removed as 0.1.x.
nzu_unfinished_move() {
  local state
  state=$(cut -d' ' -f1 "$NZU_DIR/migration/state" 2>/dev/null)
  case "$state" in
    "" | finalized | rolled-back) return 0 ;;
  esac
  printf '%s\n' "$state"
}

# --- Nearzero 0.1.x (spec 32.8) -------------------------------------------------------------------

# A container or Swarm service named nearzero… without 1.0's labels: how the installer tells a
# 0.1.x settings file from 1.0's (its nz_legacy_control_plane_present).
nzu_legacy_plane_named() {
  nzu_has docker || return 1
  local name managed component
  while IFS='|' read -r name managed component; do
    case "$name" in nearzero*) ;; *) continue ;; esac
    [ -z "$managed" ] && [ -z "$component" ] && return 0
  done < <(docker ps -a --format '{{.Names}}|{{.Label "dev.nearzero.managed"}}|{{.Label "dev.nearzero.component"}}' 2>/dev/null)
  while read -r name; do
    case "$name" in nearzero*) return 0 ;; esac
  done < <(docker service ls --format '{{.Name}}' 2>/dev/null)
  return 1
}

# Whether $NZU_DIR holds 0.1.x's settings, told apart from 1.0's the way the installer does (its
# nz_is_legacy_settings): the version is 0.1.something; or, for releases before the final one
# (which wrote no version), there is no 1.0 marker (NEARZERO_EDITION=1, which every 1.0 install
# writes) and a 0.1.x control plane is present.
nzu_legacy_settings() {
  local file="$NZU_DIR/.env" version
  [ -f "$file" ] || return 1
  version=$(sed -n 's/^[[:space:]]*NEARZERO_VERSION=//p' "$file" 2>/dev/null | tail -n 1 | tr -d '\r"'"'")
  case "$version" in
    0.1.*) return 0 ;;
    "") ;;
    *) return 1 ;;
  esac
  grep -q '^[[:space:]]*NEARZERO_EDITION=1[[:space:]]*$' "$file" 2>/dev/null && return 1
  nzu_legacy_plane_named
}

# A path with no . or .. part, so a prefix test on it means what it says.
nzu_plain_path() {
  case "$1/" in
    /[!/]*) ;;
    *) return 1 ;;
  esac
  case "$1/" in
    */./* | */../* | *//*) return 1 ;;
  esac
  return 0
}

# Adds a word to a space-separated list once.
nzu_add() {
  local list="$1" word="$2"
  [ -n "$word" ] || {
    printf '%s' "$list"
    return 0
  }
  case " $list " in
    *" $word "*) printf '%s' "$list" ;;
    *) printf '%s' "${list:+$list }$word" ;;
  esac
}

NZU_LEGACY_FOUND=""
NZU_LEGACY_CONTAINERS=""
NZU_LEGACY_CONTAINER_LABELS=""
NZU_LEGACY_SERVICES=""
NZU_LEGACY_SERVICE_LABELS=""
NZU_LEGACY_PROJECTS=""
NZU_LEGACY_VOLUMES=""
NZU_LEGACY_NETWORKS=""
NZU_LEGACY_FOLDERS=""
NZU_LEGACY_COMMAND=""
# leave, worker or stay (with NZU_LEGACY_SWARM_NOTE saying why), or nothing outside a Swarm.
NZU_LEGACY_SWARM=""
NZU_LEGACY_SWARM_NOTE=""

# Reads what Nearzero 0.1.x has on this server into the NZU_LEGACY_ lists:
# - containers without 1.0's labels in 0.1.x's Compose project or with its container names, and
#   those of Compose projects working in a folder under $NZU_ETC/compose/ (its apps' stacks).
#   1.0's carry dev.nearzero.edition=1; 1.0 installs made before that label carry the component
#   or DNS-owner label (the installer's nz_retire_old_names), so those are never taken either;
# - on a Swarm manager, the services in 0.1.x's stack (nearzero), on its network
#   nearzero-network, or with one of its container names (it can run its database and Redis as
#   services), without 1.0's label;
# - the volumes those containers, services and the services' tasks here use, without 1.0's label;
# - 0.1.x's networks, and the Compose networks of the projects above, without 1.0's label;
# - $NZU_DIR when it holds 0.1.x's settings; $NZU_ETC and the nearzero command when 0.1.x is here
#   and they hold nothing of 1.0's (1.0's server setup writes runner.env and its runner; 1.0's
#   command names its folder on an NZC_DIR line).
# NZU_LEGACY_FOUND is set when any of these is on the server.
# The whole ids of a Swarm's services, configs or secrets (never shortened).
nzu_swarm_ids() {
  local ids
  ids=$(docker "$1" ls -q 2>/dev/null) || return 0
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086
  docker "$1" inspect --format '{{.ID}}' $ids 2>/dev/null
}

nzu_legacy_inventory() {
  NZU_LEGACY_FOUND="" NZU_LEGACY_CONTAINERS="" NZU_LEGACY_CONTAINER_LABELS="" NZU_LEGACY_SERVICES=""
  NZU_LEGACY_SERVICE_LABELS="" NZU_LEGACY_PROJECTS="" NZU_LEGACY_VOLUMES="" NZU_LEGACY_NETWORKS=""
  NZU_LEGACY_FOLDERS="" NZU_LEGACY_COMMAND="" NZU_LEGACY_SWARM="" NZU_LEGACY_SWARM_NOTE=""
  local id name project folder edition component owner hit stack targets swarm manager network
  local volume ids task scope used other
  if nzu_docker; then
    while IFS='|' read -r id name project folder edition component owner; do
      [ -n "$id" ] || continue
      [ "$edition" = 1 ] && continue
      [ -n "$component$owner" ] && continue
      hit=0
      [ "$project" = "$NZU_LEGACY_PROJECT" ] && hit=1
      case " $NZU_LEGACY_CONTAINER_NAMES " in *" $name "*) hit=1 ;; esac
      case "$folder" in
        "$NZU_ETC/compose/"?*)
          if nzu_plain_path "$folder" && [ -n "$project" ]; then
            hit=1
            NZU_LEGACY_PROJECTS=$(nzu_add "$NZU_LEGACY_PROJECTS" "$project")
          fi
          ;;
      esac
      [ "$hit" = 1 ] || continue
      NZU_LEGACY_CONTAINERS=$(nzu_add "$NZU_LEGACY_CONTAINERS" "$id")
      NZU_LEGACY_CONTAINER_LABELS=$(nzu_add "$NZU_LEGACY_CONTAINER_LABELS" "$name")
    done < <(docker ps -a --format '{{.ID}}|{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}|{{.Label "dev.nearzero.edition"}}|{{.Label "dev.nearzero.component"}}|{{.Label "dev.nearzero.dns-owner"}}' 2>/dev/null)

    swarm=$(docker info --format '{{.Swarm.LocalNodeState}}|{{.Swarm.ControlAvailable}}' 2>/dev/null)
    manager=0
    case "$swarm" in
      active\|true) manager=1 ;;
      active\|*)
        NZU_LEGACY_SWARM=worker
        NZU_LEGACY_SWARM_NOTE="This server is a worker in a Swarm, which it stays in: Swarm services are removed on the Swarm's manager."
        ;;
    esac
    if [ "$manager" = 1 ]; then
      network=$(docker network inspect --format '{{.Id}}' nearzero-network 2>/dev/null)
      ids=$(docker service ls -q 2>/dev/null)
      if [ -n "$ids" ]; then
        # shellcheck disable=SC2086
        while IFS='|' read -r id name stack edition targets; do
          [ -n "$id" ] || continue
          [ "$edition" = 1 ] && continue
          hit=0
          [ "$stack" = "$NZU_LEGACY_PROJECT" ] && hit=1
          case " $NZU_LEGACY_CONTAINER_NAMES " in *" $name "*) hit=1 ;; esac
          case " $targets " in
            *" nearzero-network "*) hit=1 ;;
            *" ${network:-none} "*) [ -n "$network" ] && hit=1 ;;
          esac
          [ "$hit" = 1 ] || continue
          NZU_LEGACY_SERVICES=$(nzu_add "$NZU_LEGACY_SERVICES" "$id")
          NZU_LEGACY_SERVICE_LABELS=$(nzu_add "$NZU_LEGACY_SERVICE_LABELS" "$name")
        done < <(docker service inspect --format '{{.ID}}|{{.Spec.Name}}|{{index .Spec.Labels "com.docker.stack.namespace"}}|{{index .Spec.Labels "dev.nearzero.edition"}}|{{range .Spec.TaskTemplate.Networks}}{{.Target}} {{end}}' $ids 2>/dev/null)
      fi
    fi

    # The volumes they use: the containers', the services' own mounts and their tasks' here.
    ids="$NZU_LEGACY_CONTAINERS"
    for id in $NZU_LEGACY_SERVICES; do
      for task in $(docker ps -aq --filter "label=com.docker.swarm.service.id=$id" 2>/dev/null); do
        ids=$(nzu_add "$ids" "$task")
      done
      for volume in $(docker service inspect --format '{{range .Spec.TaskTemplate.ContainerSpec.Mounts}}{{if eq .Type "volume"}}{{.Source}} {{end}}{{end}}' "$id" 2>/dev/null); do
        NZU_LEGACY_VOLUMES=$(nzu_add "$NZU_LEGACY_VOLUMES" "$volume")
      done
    done
    for id in $ids; do
      for volume in $(docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' "$id" 2>/dev/null); do
        NZU_LEGACY_VOLUMES=$(nzu_add "$NZU_LEGACY_VOLUMES" "$volume")
      done
    done
    used=""
    for volume in $NZU_LEGACY_VOLUMES; do
      [ "$(docker volume inspect --format '{{index .Labels "dev.nearzero.edition"}}' "$volume" 2>/dev/null)" = 1 ] && continue
      used=$(nzu_add "$used" "$volume")
    done
    NZU_LEGACY_VOLUMES="$used"

    # Its networks, and the Compose networks of its projects.
    for name in $NZU_LEGACY_NETWORK_NAMES \
      $(for project in $NZU_LEGACY_PROJECT $NZU_LEGACY_PROJECTS; do
        docker network ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}' 2>/dev/null
      done); do
      docker network inspect "$name" >/dev/null 2>&1 || continue
      [ "$(docker network inspect --format '{{index .Labels "dev.nearzero.edition"}}' "$name" 2>/dev/null)" = 1 ] && continue
      NZU_LEGACY_NETWORKS=$(nzu_add "$NZU_LEGACY_NETWORKS" "$name")
    done

    # The Swarm is left only when it is 0.1.x's (its services or its swarm network are in it) and
    # holds nothing else: this server is its only node, and no other service, config or secret
    # is in it.
    if [ "$manager" = 1 ]; then
      scope=$(docker network inspect --format '{{.Scope}}' nearzero-network 2>/dev/null)
      if [ -z "$NZU_LEGACY_SERVICES" ] && [ "$scope" != swarm ]; then
        NZU_LEGACY_SWARM=stay
        NZU_LEGACY_SWARM_NOTE="This server stays in its Swarm: nothing of Nearzero 0.1.x's is in it."
      elif [ "$(docker node ls -q 2>/dev/null | grep -c .)" != 1 ]; then
        NZU_LEGACY_SWARM=stay
        NZU_LEGACY_SWARM_NOTE="This server stays in its Swarm, which has other servers in it."
      else
        other=""
        # `ls -q` shortens ids on some Docker versions; inspect gives them whole, as compared.
        for id in $(nzu_swarm_ids service); do
          case " $NZU_LEGACY_SERVICES " in *" $id "*) ;; *) other=1 ;; esac
        done
        used=""
        for id in $NZU_LEGACY_SERVICES; do
          used="$used $(docker service inspect --format '{{range .Spec.TaskTemplate.ContainerSpec.Configs}}{{.ConfigID}} {{end}}{{range .Spec.TaskTemplate.ContainerSpec.Secrets}}{{.SecretID}} {{end}}' "$id" 2>/dev/null)"
        done
        for id in $(nzu_swarm_ids config) $(nzu_swarm_ids secret); do
          case " $used " in *" $id "*) ;; *) other=1 ;; esac
        done
        if [ -n "$other" ]; then
          NZU_LEGACY_SWARM=stay
          NZU_LEGACY_SWARM_NOTE="This server stays in its Swarm, which holds services, configs or secrets that aren't Nearzero 0.1.x's."
        else
          NZU_LEGACY_SWARM=leave
        fi
      fi
    fi
  fi

  [ -n "$NZU_LEGACY_CONTAINERS$NZU_LEGACY_SERVICES$NZU_LEGACY_NETWORKS" ] && NZU_LEGACY_FOUND=1
  nzu_legacy_settings && NZU_LEGACY_FOUND=1 && NZU_LEGACY_FOLDERS="$NZU_DIR"
  # Its apps' stacks on a server, when 1.0 isn't set up there.
  if [ -d "$NZU_ETC/compose" ] && [ ! -e "$NZU_ETC/runner.env" ] && [ ! -e "$NZU_RUNNER_BIN" ]; then
    NZU_LEGACY_FOUND=1
  fi
  [ -n "$NZU_LEGACY_FOUND" ] || return 0
  if [ -d "$NZU_ETC" ] && [ ! -e "$NZU_ETC/runner.env" ] && [ ! -e "$NZU_RUNNER_BIN" ]; then
    NZU_LEGACY_FOLDERS=$(nzu_add "$NZU_LEGACY_FOLDERS" "$NZU_ETC")
  fi
  if [ -f "$NZU_BIN" ] && ! grep -q '^NZC_DIR=' "$NZU_BIN" 2>/dev/null; then
    NZU_LEGACY_COMMAND="$NZU_BIN"
  fi
  [ "$NZU_LEGACY_SWARM" = leave ] || [ -n "$NZU_LEGACY_SERVICES" ] || [ "$NZU_LEGACY_SWARM" = worker ] ||
    { NZU_LEGACY_SWARM="" && NZU_LEGACY_SWARM_NOTE=""; }
  return 0
}

# A list's words joined with commas; unnamed volumes (64 hex digits) by the start of their id.
nzu_join() {
  local word out=""
  for word in "$@"; do
    case "$word" in
      [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*)
        [ "${#word}" = 64 ] && word="${word:0:12}… (unnamed)"
        ;;
    esac
    out="${out:+$out, }$word"
  done
  printf '%s' "$out"
}

# What Nearzero 0.1.x has on this server, one line each ("Containers: …").
nzu_legacy_lines() {
  # shellcheck disable=SC2086
  {
    [ -z "$NZU_LEGACY_CONTAINER_LABELS" ] || nzu_say "Containers: $(nzu_join $NZU_LEGACY_CONTAINER_LABELS)"
    [ -z "$NZU_LEGACY_SERVICE_LABELS" ] || nzu_say "Swarm services: $(nzu_join $NZU_LEGACY_SERVICE_LABELS)"
    [ -z "$NZU_LEGACY_VOLUMES" ] || nzu_say "Volumes: $(nzu_join $NZU_LEGACY_VOLUMES)"
    [ -z "$NZU_LEGACY_NETWORKS" ] || nzu_say "Networks: $(nzu_join $NZU_LEGACY_NETWORKS)"
    [ -z "$NZU_LEGACY_FOLDERS" ] || nzu_say "Folders: $(nzu_join $NZU_LEGACY_FOLDERS)"
    [ -z "$NZU_LEGACY_COMMAND" ] || nzu_say "Command: $NZU_LEGACY_COMMAND"
  }
  case "$NZU_LEGACY_SWARM" in
    leave) nzu_say "Swarm: this server leaves the Swarm, which holds nothing else." ;;
    stay | worker) nzu_say "$NZU_LEGACY_SWARM_NOTE" ;;
  esac
}

# Names what Nearzero 0.1.x has on this server.
nzu_legacy_describe() {
  nzu_say "Nearzero 0.1.x is on this server. It has:"
  nzu_legacy_lines | sed 's/^/  /'
}

# For Nearzero's server setup (spec 32.10, --list-0.1.x): the same inventory, read-only, as
# key=value lines. legacy= is found or none; each legacy_name= names one part for the message
# (its well-known containers first, the router holding 80 and 443 leading), each legacy_line= is
# one line of the list shown before removing.
nzu_legacy_list() {
  local name names="" known
  if [ -z "$NZU_LEGACY_FOUND" ]; then
    nzu_say "legacy=none"
    return 0
  fi
  nzu_say "legacy=found"
  for known in $NZU_LEGACY_CONTAINER_NAMES; do
    case " $NZU_LEGACY_CONTAINER_LABELS $NZU_LEGACY_SERVICE_LABELS " in
      *" $known "*) names=$(nzu_add "$names" "$known") ;;
    esac
  done
  for name in $NZU_LEGACY_CONTAINER_LABELS $NZU_LEGACY_SERVICE_LABELS $NZU_LEGACY_NETWORKS $NZU_LEGACY_FOLDERS $NZU_LEGACY_COMMAND; do
    names=$(nzu_add "$names" "$name")
  done
  for name in $names; do
    nzu_say "legacy_name=$name"
  done
  [ "$NZU_LEGACY_SWARM" != leave ] || nzu_say "legacy_name=its Swarm membership"
  nzu_legacy_lines | sed 's/^/legacy_line=/'
}

# The command that removes 0.1.x without the question, with the folder when it isn't the default.
nzu_legacy_command() {
  if [ "$NZU_DIR" = "$NZU_DEFAULT_DIR" ]; then
    printf '%s -s -- --remove-0.1.x' "$NZU_COMMAND_URL"
  else
    printf '%s NEARZERO_INSTALL_DIR=%s bash -s -- --remove-0.1.x' "${NZU_COMMAND_URL% bash}" "$NZU_DIR"
  fi
}

nzu_confirm_legacy() {
  local answer
  if ! (exec 3</dev/tty) 2>/dev/null; then
    nzu_die "No terminal to confirm on, so nothing was removed." \
      "To remove Nearzero 0.1.x and everything it deployed on this server, which deletes its data and apps, run:" \
      "  $(nzu_legacy_command)"
  fi
  printf '%s\n' \
    "This deletes Nearzero 0.1.x's data and apps: its control plane and database, every app," \
    "Compose project and database it deployed here with their volumes, and the folders above." \
    "This cannot be undone." >/dev/tty
  printf 'Remove Nearzero 0.1.x? [y/N] ' >/dev/tty
  IFS= read -r answer </dev/tty || answer=""
  case "$answer" in
    y | Y | yes | Yes | YES) return 0 ;;
  esac
  nzu_say "Nothing was removed."
  exit 1
}

# Removes what nzu_legacy_inventory found, and nothing else.
NZU_LEGACY_KEPT=""
NZU_LEGACY_REMOVED=0

nzu_remove_legacy() {
  local id waited volume network left="" users
  nzu_say ""
  printf '  Removing Nearzero 0.1.x...\n'
  if [ -n "$NZU_LEGACY_SERVICES" ]; then
    # shellcheck disable=SC2086
    docker service rm $NZU_LEGACY_SERVICES >/dev/null 2>&1
    # Their tasks here stop on their own; wait for them so their volumes are free.
    waited=0
    while [ "$waited" -lt 60 ]; do
      left=""
      for id in $NZU_LEGACY_SERVICES; do
        left="$left$(docker ps -aq --filter "label=com.docker.swarm.service.id=$id" 2>/dev/null)"
      done
      [ -z "$left" ] && break
      sleep 1
      waited=$((waited + 1))
    done
  fi
  # shellcheck disable=SC2086
  [ -z "$NZU_LEGACY_CONTAINERS" ] || docker rm --force --volumes $NZU_LEGACY_CONTAINERS >/dev/null 2>&1
  if [ "$NZU_LEGACY_SWARM" = leave ]; then
    if docker swarm leave --force >/dev/null 2>&1; then
      # The bridge Docker made for the Swarm stays after leaving it; it goes too unless a
      # container still uses it (spec 32.10: nothing of 0.1.x's Swarm is left).
      if docker network inspect docker_gwbridge >/dev/null 2>&1 &&
        [ -z "$(docker network inspect --format '{{range $id, $c := .Containers}}{{$id}} {{end}}' docker_gwbridge 2>/dev/null | tr -d ' ')" ]; then
        docker network rm docker_gwbridge >/dev/null 2>&1 || true
      fi
    else
      NZU_LEGACY_KEPT="$NZU_LEGACY_KEPT
  this server's place in its Swarm (docker swarm leave --force failed)"
    fi
  fi

  # Volumes and networks something else still uses stay, and are named.
  for volume in $NZU_LEGACY_VOLUMES; do
    docker volume inspect "$volume" >/dev/null 2>&1 || continue
    users=$(docker ps -a --filter "volume=$volume" --format '{{.Names}}' 2>/dev/null | tr '\n' ' ')
    if [ -n "$users" ] || ! docker volume rm "$volume" >/dev/null 2>&1; then
      # shellcheck disable=SC2086
      NZU_LEGACY_KEPT="$NZU_LEGACY_KEPT
  the volume $(nzu_join "$volume")${users:+, used by $(nzu_join $users)}"
    fi
  done
  for network in $NZU_LEGACY_NETWORKS; do
    docker network inspect "$network" >/dev/null 2>&1 || continue
    docker network rm "$network" >/dev/null 2>&1 || NZU_LEGACY_KEPT="$NZU_LEGACY_KEPT
  the network $network, which something else still uses"
  done

  # Its files stay while its containers or services do.
  left=""
  for id in $NZU_LEGACY_CONTAINERS; do
    left="$left$(docker inspect --type container --format ' {{.Name}}' "$id" 2>/dev/null | tr -d /)"
  done
  for id in $NZU_LEGACY_SERVICES; do
    left="$left$(docker service inspect --format ' {{.Spec.Name}}' "$id" 2>/dev/null)"
  done
  [ -z "$left" ] || nzu_die "Some of Nearzero 0.1.x's containers or Swarm services couldn't be removed, so its files were kept:$left." \
    "Remove them, then run this uninstaller again."
  # Database dumps in its folder are kept, as 1.0's are.
  case " $NZU_LEGACY_FOLDERS " in
    *" $NZU_DIR "*)
      nzu_keep_backups || nzu_die "The database dumps in $NZU_DIR couldn't be moved to $NZU_KEEP_DIR, so Nearzero 0.1.x's files were kept. Copy them somewhere safe, then run this uninstaller again."
      ;;
  esac
  # shellcheck disable=SC2086
  [ -z "$NZU_LEGACY_FOLDERS" ] || rm -rf $NZU_LEGACY_FOLDERS
  [ -z "$NZU_LEGACY_COMMAND" ] || rm -f "$NZU_LEGACY_COMMAND"
  NZU_LEGACY_REMOVED=1
  printf '%s Removed Nearzero 0.1.x\n' "$NZU_MARK_OK"
  if [ -n "$NZU_LEGACY_KEPT" ]; then
    nzu_say "Kept:$NZU_LEGACY_KEPT"
  fi
}

nzu_stop_runner() {
  if nzu_has systemctl && [ -d /run/systemd/system ]; then
    if systemctl list-unit-files nearzero-runner.service >/dev/null 2>&1 &&
      systemctl cat nearzero-runner.service >/dev/null 2>&1; then
      systemctl disable --now nearzero-runner.service >/dev/null 2>&1
    fi
    if [ -f /etc/systemd/system/nearzero-runner.service ]; then
      rm -f /etc/systemd/system/nearzero-runner.service
      systemctl daemon-reload >/dev/null 2>&1
    fi
  fi
  if [ -f /etc/init.d/nearzero-runner ]; then
    rc-service nearzero-runner stop >/dev/null 2>&1
    rc-update del nearzero-runner >/dev/null 2>&1
    rm -f /etc/init.d/nearzero-runner
  fi
  # A server with no init system: setup started the runner with nohup and kept its pid (B2-12).
  # It is stopped before anything else goes, or it would put the router and network back.
  nzu_stop_pid "$(cat "$NZU_RUNNER_PID" 2>/dev/null)"
  rm -f "$NZU_RUNNER_PID"
  local pid args
  while read -r pid args; do
    case "$args" in
      "$NZU_RUNNER_BIN"* | *" $NZU_RUNNER_BIN"* | "$NZU_LIB_DIR/runner-launch"* | *" $NZU_LIB_DIR/runner-launch"*)
        nzu_stop_pid "$pid"
        ;;
    esac
  done < <(ps -e -o pid= -o args= 2>/dev/null)
  rm -f "$NZU_RUNNER_BIN"
}

# Stops one process: TERM, then KILL after 10 seconds.
nzu_stop_pid() {
  local pid="$1" waited=0
  case "$pid" in '' | *[!0-9]*) return 0 ;; esac
  [ "$pid" != "$$" ] || return 0
  kill "$pid" 2>/dev/null || return 0
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 10 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  kill -9 "$pid" 2>/dev/null
  return 0
}

# Moves the database dumps `nearzero backup-db` left in $NZU_DIR out of the way (B2-08).
NZU_KEPT_BACKUPS=""

nzu_kept_backups_note() {
  [ -n "$NZU_KEPT_BACKUPS" ] || return 0
  nzu_say ""
  nzu_say "Your database backups were kept in $NZU_KEEP_DIR:"
  # shellcheck disable=SC2086
  printf '  %s\n' $NZU_KEPT_BACKUPS
}

nzu_keep_backups() {
  local dump
  for dump in "$NZU_DIR"/nearzero-db-*.sql; do
    [ -f "$dump" ] || continue
    if [ -z "$NZU_KEPT_BACKUPS" ]; then
      mkdir -p "$NZU_KEEP_DIR" && chmod 0700 "$NZU_KEEP_DIR" || return 1
    fi
    mv -f "$dump" "$NZU_KEEP_DIR/" || return 1
    NZU_KEPT_BACKUPS="$NZU_KEPT_BACKUPS $NZU_KEEP_DIR/${dump##*/}"
  done
  return 0
}

# Nearzero's files, on the host and on servers set up from it (B2-23).
nzu_remove_files() {
  rm -rf "$NZU_DIR" "$NZU_ETC" "$NZU_RUNNER_STATE_DIR" "$NZU_SETUP_DIR" "$NZU_LIB_DIR"
  rm -f "$NZU_BIN" "$NZU_RUNNER_BIN" "$NZU_RUNNER_LOG" "$NZU_RUNNER_PID"
  if [ -L "$NZU_BIN_LINK" ] && [ "$(readlink "$NZU_BIN_LINK")" = "$NZU_BIN" ]; then
    rm -f "$NZU_BIN_LINK"
  fi
}

# The Compose projects of the stacks Nearzero deployed here, from its labelled containers and
# volumes: their networks (<project>_default and any a stack declares) carry only Compose's own
# labels, so they are found by project (C2-13). Read before the containers go.
nzu_stack_projects() {
  local work stack
  {
    docker ps -a --filter "label=$NZU_LABEL" --format '{{.Label "com.docker.compose.project"}}'
    docker volume ls --filter "label=$NZU_LABEL" --format '{{.Label "com.docker.compose.project"}}'
    # Each stack's folder in the runner's work folder is named after its project (spec 32.10):
    # its networks are found even when its containers are already gone.
    while IFS= read -r work; do
      [ -d "$work/compose" ] || continue
      for stack in "$work"/compose/*/; do
        [ -d "$stack" ] || continue
        stack="${stack%/}"
        printf '%s\n' "${stack##*/}"
      done
    done < <(nzu_work_dirs)
  } 2>/dev/null | grep -E '^[a-z0-9][a-z0-9_-]{0,62}$' | grep -vx 'nearzero1' | sort -u
}

nzu_remove_docker_objects() {
  local ids projects project
  projects=$(nzu_stack_projects)
  if [ -f "$NZU_DIR/compose.yml" ] && [ -f "$NZU_DIR/.env" ]; then
    docker compose --project-directory "$NZU_DIR" --file "$NZU_DIR/compose.yml" \
      --env-file "$NZU_DIR/.env" --profile '*' down --volumes --timeout 30 >/dev/null 2>&1
  fi
  ids=$(nzu_ids container)
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker rm --force --volumes $ids >/dev/null 2>&1
  ids=$(nzu_ids volume)
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker volume rm --force $ids >/dev/null 2>&1
  ids=$(nzu_ids network)
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker network rm $ids >/dev/null 2>&1
  # The stacks' own networks; Docker refuses one something else still uses, which stays.
  for project in $projects; do
    ids=$(docker network ls -q --filter "label=com.docker.compose.project=$project" 2>/dev/null)
    # shellcheck disable=SC2086
    [ -z "$ids" ] || docker network rm $ids >/dev/null 2>&1
  done
  if docker buildx inspect "$NZU_BUILDER" >/dev/null 2>&1; then
    docker buildx rm --force "$NZU_BUILDER" >/dev/null 2>&1
  fi
}

# The runner's work folders: on the host in its state volume, on a server in its state folder.
NZU_RUNNER_STATE_VOLUME="nearzero-runner-state"

nzu_work_dirs() {
  local mount
  mount=$(docker volume inspect --format '{{.Mountpoint}}' "$NZU_RUNNER_STATE_VOLUME" 2>/dev/null)
  [ -z "$mount" ] || printf '%s\n' "$mount/work"
  printf '%s\n' "$NZU_RUNNER_STATE_DIR/work"
}

# What the runner recorded in its work folder; read before the volumes go:
# - pulled-images: images it pulled for builds that can't carry Nearzero's label (the
#   buildpacks' builder and run images, which pack uses by name);
# - build-cache: the cache records its builds made in Docker's own builder, which carry no label
#   either (spec 32.10). Only those are removed; the rest of the builder's cache is the person's.
NZU_RUNNER_PULLED=""
NZU_RUNNER_CACHE=""

nzu_read_runner_pulled() {
  local work
  while IFS= read -r work; do
    if [ -r "$work/pulled-images" ]; then
      NZU_RUNNER_PULLED="$NZU_RUNNER_PULLED
$(grep -v '^[[:space:]]*$' "$work/pulled-images" 2>/dev/null)"
    fi
    if [ -r "$work/build-cache" ]; then
      NZU_RUNNER_CACHE="$NZU_RUNNER_CACHE
$(grep -E '^[A-Za-z0-9]{1,128}$' "$work/build-cache" 2>/dev/null)"
    fi
  done < <(nzu_work_dirs)
  return 0
}

# Removes the build cache records the runner recorded, each by its exact id. A record another
# one builds on goes once that one has, so a few rounds; one something else uses stays.
nzu_remove_build_cache() {
  local id ids _
  ids=$(printf '%s\n' "$NZU_RUNNER_CACHE" | grep -E '^[A-Za-z0-9]{1,128}$' | sort -u)
  [ -n "$ids" ] || return 0
  for _ in 1 2 3; do
    for id in $ids; do
      docker builder prune --force --all --filter "id=^$id\$" >/dev/null 2>&1
    done
  done
  return 0
}

# Removes images Nearzero built or downloaded, unless another container uses them.
NZU_KEPT_IMAGES=""

nzu_remove_pulled_image() {
  local ref="$1"
  [ -n "$ref" ] || return 0
  docker image inspect "$ref" >/dev/null 2>&1 || return 0
  if [ -n "$(docker ps -aq --filter "ancestor=$ref" 2>/dev/null)" ]; then
    NZU_KEPT_IMAGES="$NZU_KEPT_IMAGES $ref"
    return 0
  fi
  docker image rm "$ref" >/dev/null 2>&1 || NZU_KEPT_IMAGES="$NZU_KEPT_IMAGES $ref"
}

nzu_remove_images() {
  local id ref
  for id in $(nzu_ids image); do
    if [ -z "$(docker ps -aq --filter "ancestor=$id" 2>/dev/null)" ]; then
      docker image rm --force "$id" >/dev/null 2>&1
    fi
  done
  if [ -f "$NZU_DIR/.pulled-images" ]; then
    while IFS= read -r ref; do
      nzu_remove_pulled_image "$ref"
    done <"$NZU_DIR/.pulled-images"
  fi
  while IFS= read -r ref; do
    nzu_remove_pulled_image "$ref"
  done <<<"$NZU_RUNNER_PULLED"
}

# Images the stack used that the installer found already on the server: left, and listed.
nzu_images_found_before() {
  [ -f "$NZU_DIR/.env" ] || return 0
  local key value pulled="$NZU_DIR/.pulled-images"
  for key in NEARZERO_IMAGE NEARZERO_POSTGRES_IMAGE NEARZERO_ROUTER_IMAGE NEARZERO_DNS_IMAGE; do
    value=$(grep -m 1 "^$key=" "$NZU_DIR/.env" 2>/dev/null | cut -d= -f2-)
    [ -n "$value" ] || continue
    grep -qxF "$value" "$pulled" 2>/dev/null && continue
    docker image inspect "$value" >/dev/null 2>&1 && printf '%s\n' "$value"
  done
}

# --- The servers Nearzero manages (spec 32.10) ------------------------------------------------

# Lines "<name>\t<address>" of the servers whose runner is connected, and of the others.
NZU_SERVERS_CONNECTED=""
NZU_SERVERS_OFFLINE=""
# Said at the end: servers Nearzero stays on, with the command to run on each.
NZU_SERVERS_LEFT=""

nzu_control() { docker exec -i "$NZU_CONTROL" nearzero-control "$@"; }

# Whether this is a Nearzero host (it runs the control plane) and whether that runs now.
nzu_is_host() {
  [ -f "$NZU_DIR/compose.yml" ] && return 0
  [ "$(docker inspect --format '{{index .Config.Labels "dev.nearzero.component"}}' "$NZU_CONTROL" 2>/dev/null)" = control ]
}

nzu_control_running() {
  [ "$(docker inspect --format '{{.State.Running}}' "$NZU_CONTROL" 2>/dev/null)" = true ]
}

# Asks the control plane which servers it manages. Fails when it can't be asked.
nzu_servers_list() {
  local answer kind state name address
  NZU_SERVERS_CONNECTED="" NZU_SERVERS_OFFLINE=""
  nzu_control_running || return 1
  answer=$(nzu_control servers-uninstall list </dev/null 2>/dev/null) || return 1
  while IFS=$'\t' read -r kind state name address; do
    [ "$kind" = server ] && [ -n "$name" ] || continue
    if [ "$state" = connected ]; then
      NZU_SERVERS_CONNECTED="$NZU_SERVERS_CONNECTED$name"$'\t'"$address"$'\n'
    else
      NZU_SERVERS_OFFLINE="$NZU_SERVERS_OFFLINE$name"$'\t'"$address"$'\n'
    fi
  done <<<"$answer"
  return 0
}

# "  name (address)" for each line of a list.
nzu_servers_named() {
  local name address
  while IFS=$'\t' read -r name address; do
    [ -n "$name" ] || continue
    printf '  %s (%s)%s\n' "$name" "$address" "$2"
  done <<<"$1"
}

nzu_servers_leave() {
  local name address
  while IFS=$'\t' read -r name address; do
    [ -n "$name" ] || continue
    NZU_SERVERS_LEFT="$NZU_SERVERS_LEFT  $name ($address)$2"$'\n'
  done <<<"$1"
}

nzu_confirm_servers() {
  local answer
  (exec 3</dev/tty) 2>/dev/null || return 1
  printf '%s\n' \
    "Remove Nearzero from these servers too? Each one's runner deletes what Nearzero created there," \
    "data included: its apps, databases, router, DNS server, volumes and files, then itself." >/dev/tty
  printf 'Remove Nearzero from these servers? [y/N] ' >/dev/tty
  IFS= read -r answer </dev/tty || answer=""
  case "$answer" in
    y | Y | yes | Yes | YES) return 0 ;;
  esac
  return 1
}

# Before the control plane goes: lists the servers whose runner is connected, asks to remove
# Nearzero from them too (yes with --yes), has each runner tear down what Nearzero created on
# its server and waits for each result. --keep-servers skips this. A server that is offline or
# fails is named with the command to run on it.
nzu_servers_step() {
  local yes="$1" keep="$2" kind state name address message
  nzu_docker && nzu_is_host || return 0
  if ! nzu_servers_list; then
    NZU_SERVERS_LEFT="  any server Nearzero manages: its control plane isn't running, so they couldn't be listed or reached"$'\n'
    return 0
  fi
  [ -n "$NZU_SERVERS_CONNECTED$NZU_SERVERS_OFFLINE" ] || return 0
  if [ "$keep" = 1 ]; then
    nzu_servers_leave "$NZU_SERVERS_CONNECTED$NZU_SERVERS_OFFLINE" ", kept with --keep-servers"
    return 0
  fi
  nzu_say ""
  nzu_say "Nearzero manages these servers:"
  nzu_servers_named "$NZU_SERVERS_CONNECTED" ""
  nzu_servers_named "$NZU_SERVERS_OFFLINE" ": offline, so Nearzero can't be removed from it from here"
  nzu_servers_leave "$NZU_SERVERS_OFFLINE" ", offline"
  [ -n "$NZU_SERVERS_CONNECTED" ] || return 0
  if [ "$yes" != 1 ] && ! nzu_confirm_servers; then
    nzu_servers_leave "$NZU_SERVERS_CONNECTED" ""
    return 0
  fi
  nzu_say ""
  nzu_say "  Removing Nearzero from the servers it manages (this waits for each one)..."
  local answered=""
  while IFS=$'\t' read -r kind state name address message; do
    [ "$kind" = result ] && [ -n "$name" ] || continue
    answered=1
    case "$state" in
      removed)
        printf '%s Removed Nearzero from %s (%s)%s\n' "$NZU_MARK_OK" "$name" "$address" "${message:+: $message}"
        ;;
      offline)
        nzu_say "  $name ($address) is offline, so Nearzero wasn't removed from it."
        nzu_servers_leave "$name"$'\t'"$address" ", offline"
        ;;
      *)
        nzu_say "  Nearzero couldn't be removed from $name ($address)${message:+: $message}"
        nzu_servers_leave "$name"$'\t'"$address" ", which failed"
        ;;
    esac
  done < <(nzu_control servers-uninstall run </dev/null 2>/dev/null)
  if [ -z "$answered" ]; then
    nzu_say "  Nearzero's control plane didn't answer, so Nearzero wasn't removed from its servers."
    nzu_servers_leave "$NZU_SERVERS_CONNECTED" ""
  fi
}

# The servers Nearzero stays on, each with the one command that removes it there.
nzu_servers_left_note() {
  [ -n "$NZU_SERVERS_LEFT" ] || return 0
  nzu_say ""
  nzu_say "Nearzero is still on these servers:"
  printf '%s' "$NZU_SERVERS_LEFT"
  nzu_say "To remove it from one, run this on that server: $NZU_COMMAND_URL"
}

main() {
  local yes=0 remove_legacy=0 keep_servers=0 list_legacy=0 only_legacy=0 argument
  case "${NEARZERO_UNINSTALL_YES:-}" in true | 1 | yes) yes=1 ;; esac
  for argument in "$@"; do
    case "$argument" in
      --yes | -y) yes=1 ;;
      --remove-0.1.x) remove_legacy=1 ;;
      --keep-servers) keep_servers=1 ;;
      # For Nearzero's server setup (spec 32.10): list 0.1.x's parts, or remove only those.
      --list-0.1.x) list_legacy=1 ;;
      --only-0.1.x) only_legacy=1 ;;
      -h | --help)
        nzu_say "Usage: $NZU_COMMAND_URL [-s -- [--yes] [--remove-0.1.x] [--keep-servers]]"
        nzu_say "  --yes           Remove Nearzero without the question. Never removes Nearzero 0.1.x."
        nzu_say "  --remove-0.1.x  Remove Nearzero 0.1.x, when it is on the server, without its question."
        nzu_say "  --keep-servers  Leave Nearzero on the servers it manages (on the Nearzero host)."
        exit 0
        ;;
      *) nzu_die "Unknown option: $argument. The options are --yes, --remove-0.1.x and --keep-servers." ;;
    esac
  done
  [ "$(id -u)" = 0 ] || nzu_die "Run the uninstaller as root: $NZU_COMMAND_URL"
  nzu_choose_dir

  # Server setup reads 0.1.x's parts with these same rules, changing nothing (spec 32.10).
  if [ "$list_legacy" = 1 ]; then
    nzu_legacy_inventory
    nzu_legacy_list
    exit 0
  fi

  if [ "$only_legacy" = 0 ] && ! nzu_anything_installed; then
    # Only 0.1.x's containers may be left, with no files of either version.
    nzu_docker && nzu_legacy_inventory
    if [ -z "$NZU_LEGACY_FOUND" ]; then
      nzu_say "Nearzero isn't installed on this server, so nothing was removed."
      exit 0
    fi
  fi
  # Docker installed but stopped: its containers (restart policies) would come back when it
  # starts, with their files gone. Nothing is removed until it runs.
  if nzu_has docker && ! nzu_docker; then
    nzu_die "Docker is installed but isn't running, so Nearzero's containers, volumes and images can't be removed, and nothing was." \
      "Start Docker (for example: sudo systemctl start docker), then run this uninstaller again."
  fi
  local move
  move=$(nzu_unfinished_move)
  if [ -n "$move" ]; then
    nzu_die "A move from Nearzero 0.1.x on this server isn't finalized ($move), so nothing was removed." \
      "To keep 1.0 and delete 0.1.x's data, run: sudo nearzero migrate finalize" \
      "To go back to 0.1.x instead, run: sudo nearzero migrate rollback" \
      "Then run this uninstaller again."
  fi

  # Nearzero 0.1.x first (spec 32.8): named, asked for (or --remove-0.1.x), then removed.
  nzu_legacy_inventory
  if [ -n "$NZU_LEGACY_FOUND" ]; then
    nzu_legacy_describe
    if [ "$remove_legacy" = 0 ] && [ "$yes" = 1 ]; then
      nzu_die "--yes never removes Nearzero 0.1.x, so nothing was removed." \
        "To remove Nearzero 0.1.x and everything it deployed on this server, which deletes its data and apps, run:" \
        "  $(nzu_legacy_command)"
    fi
    [ "$remove_legacy" = 1 ] || nzu_confirm_legacy
    nzu_remove_legacy
    [ "$only_legacy" = 0 ] || exit 0
    if ! nzu_anything_installed; then
      nzu_kept_backups_note
      nzu_say ""
      nzu_say "Install Nearzero 1.0 with: $NZU_INSTALL_COMMAND"
      exit 0
    fi
    nzu_say ""
    nzu_say "Nearzero 1.0 is on this server too."
  elif [ "$remove_legacy" = 1 ] || [ "$only_legacy" = 1 ]; then
    nzu_say "Nearzero 0.1.x isn't on this server."
  fi
  # Removing only 0.1.x (server setup's "Remove 0.1.x from this server"): 1.0 stays as it is.
  [ "$only_legacy" = 0 ] || exit 0
  [ "$yes" = 1 ] || nzu_confirm
  # The servers it manages, before the control plane goes (spec 32.10).
  nzu_servers_step "$yes" "$keep_servers"

  local docker_ok=0 left_before=""
  nzu_docker && docker_ok=1
  nzu_say ""
  if [ "$docker_ok" = 1 ]; then
    left_before=$(nzu_images_found_before)
    printf '  Removing Nearzero and what it deployed...\n'
    nzu_read_runner_pulled
    nzu_stop_runner
    nzu_remove_docker_objects
    nzu_remove_images
    nzu_remove_build_cache
    # Files stay while containers that use them remain (R4-02).
    local remaining
    remaining=$(nzu_ids container)$(nzu_ids volume)$(nzu_ids network)
    [ -z "$remaining" ] || nzu_die "Some of Nearzero's Docker objects couldn't be removed, so its files were kept. List them with:" \
      "  docker ps -a --filter label=$NZU_LABEL; docker volume ls --filter label=$NZU_LABEL" \
      "Remove them, then run this uninstaller again."
  else
    nzu_stop_runner
  fi
  nzu_keep_backups || nzu_die "The database dumps in $NZU_DIR couldn't be moved to $NZU_KEEP_DIR, so Nearzero's files were kept. Copy them somewhere safe, then run this uninstaller again."
  nzu_remove_files
  printf '%s Removed Nearzero\n' "$NZU_MARK_OK"

  nzu_kept_backups_note
  nzu_say ""
  nzu_say "Left in place: Docker, and what server setup may have added (a swap file, rclone, SSH"
  nzu_say "hardening). External databases weren't touched."
  nzu_servers_left_note
  local leftover
  # shellcheck disable=SC2086
  leftover=$(printf '%s\n' $left_before $NZU_KEPT_IMAGES | sed '/^$/d' | sort -u)
  if [ -n "$leftover" ]; then
    nzu_say "These images were kept because they were on this server before Nearzero, or something"
    nzu_say "else still uses them:"
    printf '%s\n' "$leftover" | sed 's/^/  /'
  fi
}

main "$@"
