#!/usr/bin/env bash
#
# Nearzero uninstaller (spec 03 3.3). Removes Nearzero and everything it deployed on this server.
#
#   curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash
#   curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash -s -- --yes     (no questions)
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
# On a server set up from Nearzero it also removes what server setup added there (spec 32.23b),
# from the list setup keeps of it: the firewall rules for 80 and 443 it opened, the Docker CLI
# plugins it installed, its SSH configuration backup, Nearzero's Docker daemon log and
# /var/lib/nearzero, even after a setup that stopped early. Docker, the Docker group, a swap file,
# rclone and the hardened SSH settings stay.
#
# On the Nearzero host it first lists the servers Nearzero manages whose runner is connected and
# asks to remove Nearzero from them too (--yes says yes; --keep-servers skips it). Each runner
# then tears down what Nearzero created on its server (the runner command server.uninstall) and
# the uninstaller waits for each result. A server that is offline or fails is named with the one
# command to run on it: this uninstaller. When the control plane isn't running, the servers are
# read from its database before it goes (starting the database alone if it must) and each is
# named with that command; when they can't be read at all, it says so and asks before going on.
#
# It stops before removing anything when Docker is installed but not running (Nearzero's
# containers would come back when it starts), or when a move from 0.1.x isn't finalized, and
# says what to run.
#
# Nearzero 0.1.x on the server (spec 32.8; moving it to 1.0 isn't available) is read from the
# server, never guessed: the containers of its control plane, its Swarm services and their tasks
# here, its apps' Compose projects, its networks, the volumes those used and those its projects
# and stacks left behind, its folders when they hold its files, and its command. It names them
# and asks before removing them, since that deletes 0.1.x's data and apps; --remove-0.1.x removes
# them without the question, and --yes alone never does. A server whose Swarm only ever held
# 0.1.x's things leaves it, manager or worker, and Docker's docker_gwbridge network goes with it.
# Then it goes on to 1.0 as above, if 1.0 is on the server too.
#
# Nothing runs until the last line calls main, so a download cut short runs nothing.

set -o pipefail

NZU_COMMAND_URL="curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash"
NZU_INSTALL_COMMAND="curl -fsSL https://cdn.nearzero.dev/install.sh | sudo bash"

# >>> NEARZERO_LEGACY_INVENTORY
# Finding Nearzero 0.1.x on a server (spec 32.8, 32.23b). install.sh carries this block as it is
# (installer/scripts/embed.ts), so the installer finds 0.1.x exactly the way the uninstaller does.

NZU_DEFAULT_DIR="/opt/nearzero"
NZU_DIR="$NZU_DEFAULT_DIR"
NZU_ETC="/etc/nearzero"
NZU_BIN="/usr/local/bin/nearzero"
NZU_RUNNER_BIN="/usr/local/bin/nearzero-runner"
# Nearzero 0.1.x's own names on a server (spec 32.8): its control plane's Compose project and
# the containers it runs by name, and its networks (the apps' shared network and the router's).
# Its apps' Compose projects work in folders under $NZU_ETC/compose/.
NZU_LEGACY_PROJECT="nearzero"
NZU_LEGACY_CONTAINER_NAMES="nearzero-traefik nearzero-docker-proxy nearzero-monitoring nearzero-dns nearzero-postgres nearzero-redis"
NZU_LEGACY_NETWORK_NAMES="nearzero-network nearzero-traefik-control"
# 1 reads only files, never Docker (the installer's dry run away from a Linux server).
NZU_LEGACY_FILES_ONLY=""

nzu_say() { printf '%s\n' "$*"; }

nzu_has() { command -v "$1" >/dev/null 2>&1; }

nzu_docker() { nzu_has docker && docker info >/dev/null 2>&1; }

# A container or Swarm service named nearzero… without 1.0's labels: for a settings file from
# before 0.1.x's final release, which wrote no version.
nzu_legacy_plane_named() {
  [ "$NZU_LEGACY_FILES_ONLY" != 1 ] && nzu_has docker || return 1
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

# Whether a folder ($NZU_DIR when none is named) holds 0.1.x's settings, told apart from 1.0's
# (spec 29.2 step 2): the version is 0.1.something; or, for releases before the final one (which
# wrote no version), there is no 1.0 marker (NEARZERO_EDITION=1, which every 1.0 install writes)
# and a 0.1.x control plane is present.
nzu_legacy_settings() {
  local file="${1:-$NZU_DIR}/.env" version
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

# Adds a path to a list of plain paths; one with a space or a . or .. part is left out.
nzu_add_path() {
  case "$2" in *[[:space:]]*) printf '%s' "$1" && return 0 ;; esac
  if nzu_plain_path "$2"; then nzu_add "$1" "${2%/}"; else printf '%s' "$1"; fi
}

# Whether a folder holds 0.1.x's files (spec 32.23b): never one holding 1.0's (its compose file
# or its settings); one whose settings file is 0.1.x's, whose Compose file runs 0.1.x's router,
# or that a 0.1.x container or service worked in, read its Compose file from or mounted.
nzu_legacy_folder() {
  local folder="$1" path file
  [ -d "$folder" ] || return 1
  grep -qx 'name: nearzero1' "$folder/compose.yml" 2>/dev/null && return 1
  grep -q '^[[:space:]]*NEARZERO_EDITION=1[[:space:]]*$' "$folder/.env" 2>/dev/null && return 1
  nzu_legacy_settings "$folder" && return 0
  for file in docker-compose.yml docker-compose.yaml compose.yml compose.yaml; do
    grep -Eq "^[[:space:]]*container_name:[[:space:]]*[\"']?nearzero-(traefik|docker-proxy|monitoring)[\"']?[[:space:]]*$" \
      "$folder/$file" 2>/dev/null && return 0
  done
  for path in $NZU_LEGACY_PATHS; do
    case "$path/" in "$folder/"*) return 0 ;; esac
  done
  return 1
}

# The Compose project names of the apps' stack folders under $NZU_ETC/compose/, as Compose names
# a project after its folder.
nzu_legacy_folder_projects() {
  local stack name
  for stack in "$NZU_ETC"/compose/*/; do
    [ -d "$stack" ] || continue
    stack="${stack%/}"
    name=$(printf '%s' "${stack##*/}" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')
    case "$name" in [a-z0-9]*) printf '%s\n' "$name" ;; esac
  done
}

# The whole ids of a Swarm's services, configs or secrets (never shortened).
nzu_swarm_ids() {
  local ids
  ids=$(docker "$1" ls -q 2>/dev/null) || return 0
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086
  docker "$1" inspect --format '{{.ID}}' $ids 2>/dev/null
}

# How many other servers of this server's Swarm are up (one that left it shows as down).
nzu_swarm_peers() {
  docker node ls --format '{{.Self}}|{{.Status}}' 2>/dev/null | grep -v '^true|' | grep -vci '|down$'
}

NZU_LEGACY_FOUND=""
NZU_LEGACY_CONTAINERS=""
NZU_LEGACY_CONTAINER_LABELS=""
NZU_LEGACY_SERVICES=""
NZU_LEGACY_SERVICE_LABELS=""
# 0.1.x's Swarm tasks on this server (on a worker, all that shows of its services here).
NZU_LEGACY_TASKS=""
NZU_LEGACY_PROJECTS=""
NZU_LEGACY_STACKS=""
NZU_LEGACY_VOLUMES=""
NZU_LEGACY_NETWORKS=""
NZU_LEGACY_FOLDERS=""
NZU_LEGACY_COMMAND=""
# Folders 0.1.x's containers and services worked in, read their Compose files from or mounted.
NZU_LEGACY_PATHS=""
# leave or stay (with NZU_LEGACY_SWARM_NOTE saying why), or nothing outside a Swarm; the role is
# manager or worker.
NZU_LEGACY_SWARM=""
NZU_LEGACY_SWARM_NOTE=""
NZU_LEGACY_SWARM_ROLE=""

# Reads what Nearzero 0.1.x has on this server into the NZU_LEGACY_ lists:
# - containers without 1.0's labels in 0.1.x's Compose project or with its container names, and
#   those of Compose projects working in a folder under $NZU_ETC/compose/ (its apps' stacks).
#   1.0's carry dev.nearzero.edition=1; 1.0 installs made before that label carry the component
#   or DNS-owner label (the installer's nz_retire_old_names), so those are never taken either;
# - on a Swarm manager, the services in 0.1.x's stack (nearzero), on its network
#   nearzero-network, or with one of its container names (it can run its database and Redis as
#   services), without 1.0's label; on a worker, the tasks of such services running here;
# - the volumes those containers, services and tasks use, and the volumes Compose or Swarm made
#   for 0.1.x's projects and stacks that nothing uses any more, without 1.0's label;
# - 0.1.x's networks, and the Compose networks of the projects above, without 1.0's label;
# - $NZU_DIR (and /opt/nearzero) when it holds 0.1.x's files and nothing of 1.0's;
#   $NZU_ETC/compose (its apps' stacks), all of $NZU_ETC when it holds nothing of 1.0's (1.0's
#   server setup writes runner.env and its runner), and the nearzero command when it isn't 1.0's
#   (1.0's names its folder on an NZC_DIR line);
# - whether this server leaves its Swarm: when the Swarm only ever held 0.1.x's things. A
#   manager leaves when no other server is up in it and no other service, config or secret is in
#   it; a worker leaves when 0.1.x's tasks, network or stack volumes show it joined for 0.1.x and
#   nothing else of the Swarm runs here.
# NZU_LEGACY_FOUND is set when any of these is on the server.
nzu_legacy_inventory() {
  NZU_LEGACY_FOUND="" NZU_LEGACY_CONTAINERS="" NZU_LEGACY_CONTAINER_LABELS="" NZU_LEGACY_SERVICES=""
  NZU_LEGACY_SERVICE_LABELS="" NZU_LEGACY_TASKS="" NZU_LEGACY_PROJECTS="" NZU_LEGACY_STACKS=""
  NZU_LEGACY_VOLUMES="" NZU_LEGACY_NETWORKS="" NZU_LEGACY_FOLDERS="" NZU_LEGACY_COMMAND=""
  NZU_LEGACY_PATHS="" NZU_LEGACY_SWARM="" NZU_LEGACY_SWARM_NOTE="" NZU_LEGACY_SWARM_ROLE=""
  local id name project folder files edition component owner service stack networks hit file
  local swarm manager=0 worker=0 others="" foreign="" network targets ids task volume kind source
  local scope other used evidence=""
  if [ "$NZU_LEGACY_FILES_ONLY" != 1 ] && nzu_docker; then
    swarm=$(docker info --format '{{.Swarm.LocalNodeState}}|{{.Swarm.ControlAvailable}}' 2>/dev/null)
    case "$swarm" in
      active\|true) manager=1 NZU_LEGACY_SWARM_ROLE=manager ;;
      active\|*) worker=1 NZU_LEGACY_SWARM_ROLE=worker ;;
    esac
    while IFS='|' read -r id name project folder files edition component owner service stack networks; do
      [ -n "$id" ] || continue
      if [ "$edition" = 1 ] || [ -n "$component$owner" ]; then
        foreign=$(nzu_add "$foreign" "$project")
        continue
      fi
      if [ -n "$service" ]; then
        # A Swarm task: 0.1.x's when its service is in 0.1.x's stack, has one of its names or
        # is on its network. On a manager its service is read below.
        hit=0
        [ "$stack" = "$NZU_LEGACY_PROJECT" ] && hit=1
        case " $NZU_LEGACY_CONTAINER_NAMES " in *" $service "*) hit=1 ;; esac
        case ",$networks," in *",nearzero-network,"*) hit=1 ;; esac
        if [ "$hit" = 1 ]; then
          NZU_LEGACY_TASKS=$(nzu_add "$NZU_LEGACY_TASKS" "$id")
          NZU_LEGACY_STACKS=$(nzu_add "$NZU_LEGACY_STACKS" "$stack")
          [ "$manager" = 1 ] || NZU_LEGACY_CONTAINER_LABELS=$(nzu_add "$NZU_LEGACY_CONTAINER_LABELS" "$name")
        else
          others=1
        fi
        continue
      fi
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
      if [ "$hit" = 0 ]; then
        foreign=$(nzu_add "$foreign" "$project")
        continue
      fi
      NZU_LEGACY_CONTAINERS=$(nzu_add "$NZU_LEGACY_CONTAINERS" "$id")
      NZU_LEGACY_CONTAINER_LABELS=$(nzu_add "$NZU_LEGACY_CONTAINER_LABELS" "$name")
      NZU_LEGACY_PATHS=$(nzu_add_path "$NZU_LEGACY_PATHS" "$folder")
      for file in ${files//,/ }; do
        NZU_LEGACY_PATHS=$(nzu_add_path "$NZU_LEGACY_PATHS" "${file%/*}")
      done
    done < <(docker ps -a --format '{{.ID}}|{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}|{{.Label "com.docker.compose.project.config_files"}}|{{.Label "dev.nearzero.edition"}}|{{.Label "dev.nearzero.component"}}|{{.Label "dev.nearzero.dns-owner"}}|{{.Label "com.docker.swarm.service.name"}}|{{.Label "com.docker.stack.namespace"}}|{{.Networks}}' 2>/dev/null)

    if [ "$manager" = 1 ]; then
      network=$(docker network inspect --format '{{.ID}}' nearzero-network 2>/dev/null)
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
          NZU_LEGACY_STACKS=$(nzu_add "$NZU_LEGACY_STACKS" "$stack")
        done < <(docker service inspect --format '{{.ID}}|{{.Spec.Name}}|{{index .Spec.Labels "com.docker.stack.namespace"}}|{{index .Spec.Labels "dev.nearzero.edition"}}|{{range .Spec.TaskTemplate.Networks}}{{.Target}} {{end}}' $ids 2>/dev/null)
      fi
    fi

    # The volumes they use (the containers', the services' own mounts and their tasks'), and the
    # folders they mount.
    ids="$NZU_LEGACY_CONTAINERS $NZU_LEGACY_TASKS"
    for id in $NZU_LEGACY_SERVICES; do
      for task in $(docker ps -aq --filter "label=com.docker.swarm.service.id=$id" 2>/dev/null); do
        ids=$(nzu_add "$ids" "$task")
      done
      while IFS='|' read -r kind source; do
        case "$kind" in
          volume) NZU_LEGACY_VOLUMES=$(nzu_add "$NZU_LEGACY_VOLUMES" "$source") ;;
          bind) NZU_LEGACY_PATHS=$(nzu_add_path "$NZU_LEGACY_PATHS" "$source") ;;
        esac
      done < <(docker service inspect --format '{{range .Spec.TaskTemplate.ContainerSpec.Mounts}}{{.Type}}|{{.Source}}{{println}}{{end}}' "$id" 2>/dev/null)
    done
    for id in $ids; do
      while IFS='|' read -r kind name source; do
        case "$kind" in
          volume) NZU_LEGACY_VOLUMES=$(nzu_add "$NZU_LEGACY_VOLUMES" "$name") ;;
          bind) NZU_LEGACY_PATHS=$(nzu_add_path "$NZU_LEGACY_PATHS" "$source") ;;
        esac
      done < <(docker inspect --format '{{range .Mounts}}{{.Type}}|{{.Name}}|{{.Source}}{{println}}{{end}}' "$id" 2>/dev/null)
    done
    # And those nothing uses any more (spec 32.23b): the volumes Compose made for 0.1.x's control
    # plane and its apps' projects (a project someone else's container uses too is left out), and
    # those Swarm made for its stacks.
    for project in $NZU_LEGACY_PROJECT $NZU_LEGACY_PROJECTS $(nzu_legacy_folder_projects); do
      case " $foreign " in *" $project "*) continue ;; esac
      for volume in $(docker volume ls -q --filter "label=com.docker.compose.project=$project" 2>/dev/null); do
        NZU_LEGACY_VOLUMES=$(nzu_add "$NZU_LEGACY_VOLUMES" "$volume")
      done
    done
    for stack in $NZU_LEGACY_PROJECT $NZU_LEGACY_STACKS; do
      for volume in $(docker volume ls -q --filter "label=com.docker.stack.namespace=$stack" 2>/dev/null); do
        NZU_LEGACY_VOLUMES=$(nzu_add "$NZU_LEGACY_VOLUMES" "$volume")
        evidence=1
      done
    done
    used=""
    for volume in $NZU_LEGACY_VOLUMES; do
      case "$(docker volume inspect --format '{{index .Labels "dev.nearzero.edition"}}|{{index .Labels "dev.nearzero.managed"}}' "$volume" 2>/dev/null)" in
        1\|* | *\|true) continue ;;
      esac
      used=$(nzu_add "$used" "$volume")
    done
    NZU_LEGACY_VOLUMES="$used"

    # Its networks, and the Compose networks of its projects. A worker can't remove the Swarm's
    # networks: they go when it leaves the Swarm.
    for name in $NZU_LEGACY_NETWORK_NAMES \
      $(for project in $NZU_LEGACY_PROJECT $NZU_LEGACY_PROJECTS; do
        docker network ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}' 2>/dev/null
      done); do
      docker network inspect "$name" >/dev/null 2>&1 || continue
      [ "$(docker network inspect --format '{{index .Labels "dev.nearzero.edition"}}' "$name" 2>/dev/null)" = 1 ] && continue
      if [ "$worker" = 1 ] && [ "$(docker network inspect --format '{{.Scope}}' "$name" 2>/dev/null)" = swarm ]; then
        evidence=1
        continue
      fi
      NZU_LEGACY_NETWORKS=$(nzu_add "$NZU_LEGACY_NETWORKS" "$name")
    done

    # A manager leaves the Swarm only when it is 0.1.x's (its services or its swarm network are in
    # it) and holds nothing else: no other server is up in it, and no other service, config or
    # secret is in it.
    if [ "$manager" = 1 ]; then
      scope=$(docker network inspect --format '{{.Scope}}' nearzero-network 2>/dev/null)
      if [ -z "$NZU_LEGACY_SERVICES" ] && [ "$scope" != swarm ]; then
        NZU_LEGACY_SWARM=stay
        NZU_LEGACY_SWARM_NOTE="This server stays in its Swarm: nothing of Nearzero 0.1.x's is in it."
      elif [ "$(nzu_swarm_peers)" != 0 ]; then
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
    elif [ "$worker" = 1 ]; then
      [ -z "$NZU_LEGACY_TASKS" ] || evidence=1
      if [ -n "$others" ]; then
        NZU_LEGACY_SWARM=stay
        NZU_LEGACY_SWARM_NOTE="This server stays in its Swarm, which runs services here that aren't Nearzero 0.1.x's: 0.1.x's Swarm services are removed on the Swarm's manager."
      elif [ -n "$evidence" ]; then
        NZU_LEGACY_SWARM=leave
      else
        NZU_LEGACY_SWARM=stay
        NZU_LEGACY_SWARM_NOTE="This server stays in its Swarm: nothing of Nearzero 0.1.x's runs in it here. If it joined the Swarm only for 0.1.x, leave it with: docker swarm leave"
      fi
    fi
  fi

  [ -n "$NZU_LEGACY_CONTAINERS$NZU_LEGACY_SERVICES$NZU_LEGACY_TASKS$NZU_LEGACY_VOLUMES$NZU_LEGACY_NETWORKS$evidence" ] &&
    NZU_LEGACY_FOUND=1
  for folder in "$NZU_DIR" "$NZU_DEFAULT_DIR"; do
    case " $NZU_LEGACY_FOLDERS " in *" $folder "*) continue ;; esac
    nzu_legacy_folder "$folder" || continue
    NZU_LEGACY_FOUND=1
    NZU_LEGACY_FOLDERS=$(nzu_add "$NZU_LEGACY_FOLDERS" "$folder")
  done
  # Its apps' stacks on a server.
  [ -d "$NZU_ETC/compose" ] && NZU_LEGACY_FOUND=1
  [ -n "$NZU_LEGACY_FOUND" ] || return 0
  if [ -d "$NZU_ETC" ] && [ ! -e "$NZU_ETC/runner.env" ] && [ ! -e "$NZU_RUNNER_BIN" ]; then
    NZU_LEGACY_FOLDERS=$(nzu_add "$NZU_LEGACY_FOLDERS" "$NZU_ETC")
  elif [ -d "$NZU_ETC/compose" ]; then
    NZU_LEGACY_FOLDERS=$(nzu_add "$NZU_LEGACY_FOLDERS" "$NZU_ETC/compose")
  fi
  if [ -f "$NZU_BIN" ] && ! grep -q '^NZC_DIR=' "$NZU_BIN" 2>/dev/null; then
    NZU_LEGACY_COMMAND="$NZU_BIN"
  fi
  [ "$NZU_LEGACY_SWARM" = leave ] || [ -n "$NZU_LEGACY_SERVICES$NZU_LEGACY_TASKS" ] || [ "$worker" = 1 ] ||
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
  case "$NZU_LEGACY_SWARM:$NZU_LEGACY_SWARM_ROLE" in
    leave:manager) nzu_say "Swarm: this server leaves the Swarm, which holds nothing else. Docker's docker_gwbridge network goes with it." ;;
    leave:worker) nzu_say "Swarm: this server leaves the Swarm it joined for Nearzero 0.1.x, which runs nothing else here. Docker's docker_gwbridge network goes with it." ;;
    stay:*) nzu_say "$NZU_LEGACY_SWARM_NOTE" ;;
  esac
}
# <<< NEARZERO_LEGACY_INVENTORY

# The installer's link for sudo's secure_path (RHEL, Amazon Linux).
NZU_BIN_LINK="/usr/bin/nearzero"
# What server setup puts on a server besides /etc/nearzero (apps/control/src/server-setup).
NZU_RUNNER_STATE_DIR="/var/lib/nearzero-runner"
NZU_SETUP_DIR="/var/lib/nearzero"
NZU_LIB_DIR="/usr/local/lib/nearzero"
NZU_RUNNER_LOG="/var/log/nearzero-runner.log"
NZU_RUNNER_PID="/run/nearzero-runner.pid"
# Where database dumps in $NZU_DIR are kept (spec 03 3.3: back up first, then uninstall).
NZU_KEEP_DIR="/var/backups/nearzero"
# 1.0's own label and project (spec 29.5 "No shared names with 0.1.x"): a 0.1.x install's things
# on the same server never carry them.
NZU_LABEL="dev.nearzero.edition=1"
NZU_PROJECT_LABEL="com.docker.compose.project=nearzero1"
# The buildx builder Railpack builds use (its BuildKit container and cache carry the label).
NZU_BUILDER="nearzero-railpack"
# The buildpacks caches pack named itself, without labels, for Nearzero's images (spec 32.24):
# exactly the names pack 0.40 gives the launch cache of nearzero/<app name>:<8 hex digits>, so a
# person's own pack caches never match (the same pattern as NEARZERO_PACK_CACHE in
# packages/shared build-rules.ts; Nearzero's runners never made build or kaniko caches). Such a
# cache is Nearzero's only when its app is one Nearzero ran here (spec 32.28f, NZU_APPS).
NZU_PACK_CACHE='^pack-cache-nearzero_[a-z0-9._-]+_[0-9a-f]{8}-[0-9a-f]{12}\.launch$'
# The control plane's container, which lists the servers and asks their runners (spec 32.10), and
# the bundled database, read when the control plane can't be asked (spec 32.23b).
NZU_CONTROL="nearzero-control"
NZU_DATABASE="nearzero1-postgres"
NZU_MARK_OK="✓"

# >>> NEARZERO_SETUP_ADDED
# What server setup added to a server that doesn't carry Nearzero's name (spec 32.23b), read from
# the list setup keeps in /var/lib/nearzero/setup-added (apps/control/src/server-setup/scripts.ts).
# Only these lines are acted on, so nothing else is ever removed:
#   firewall ufw|firewalld|iptables 80/tcp|443/tcp|443/udp   a rule it opened (none already there)
#   cli-plugin docker-compose|docker-buildx                   a Docker CLI plugin it installed
#   folder /usr/local/lib/docker[/cli-plugins]                a folder it made for them
# Each rule and plugin is removed once (spec 32.29b): once the list has been used, its firewall
# and cli-plugin lines read "done <line>", which every later pass skips (the runner's removal
# script after its answer, a delete or an uninstaller that runs again), so an identical rule or a
# plugin the person added since stays.
# A setup before 1.1.0-dev kept no list: Nearzero's server delete names the plugins its log shows
# it installed (NZU_SETUP_PLUGINS, docker-compose and docker-buildx only; spec 32.28e), and the
# firewall rules it may have opened stay.
# Its SSH configuration backup and Nearzero's Docker daemon log carry Nearzero's name and go
# whatever the list says. Docker, the Docker group and the hardened SSH settings stay. Plain sh:
# the runner's removal script carries this block too (runner/src/uninstall), so a server loses
# the same things however Nearzero is removed from it.
NZU_SETUP_ADDED="/var/lib/nearzero/setup-added"
NZU_SSHD_CONFIG="/etc/ssh/sshd_config"
NZU_DOCKERD_LOG="/var/log/nearzero-dockerd.log"
NZU_CLI_PLUGINS="/usr/local/lib/docker/cli-plugins"
# What was removed, one line each, for the uninstaller's last lines.
NZU_SETUP_REMOVED=""
NZU_SETUP_PLUGINS=""

nzu_setup_removed() {
  NZU_SETUP_REMOVED="${NZU_SETUP_REMOVED}$1
"
}

nzu_remove_setup_added() {
  nzu_reload=""
  if [ -f "$NZU_SETUP_ADDED" ]; then
    while read -r nzu_kind nzu_what nzu_rule nzu_more; do
      [ -z "$nzu_more" ] || continue
      case "$nzu_kind $nzu_what $nzu_rule" in
        "firewall ufw 80/tcp" | "firewall ufw 443/tcp" | "firewall ufw 443/udp")
          ufw delete allow "$nzu_rule" >/dev/null 2>&1 </dev/null &&
            nzu_setup_removed "the ufw rule allowing $nzu_rule"
          ;;
        "firewall firewalld 80/tcp" | "firewall firewalld 443/tcp" | "firewall firewalld 443/udp")
          firewall-cmd --permanent --remove-port="$nzu_rule" >/dev/null 2>&1 </dev/null &&
            nzu_reload=1 && nzu_setup_removed "the firewalld rule allowing $nzu_rule"
          ;;
        "firewall iptables 80/tcp" | "firewall iptables 443/tcp" | "firewall iptables 443/udp")
          iptables -D INPUT -p "${nzu_rule#*/}" --dport "${nzu_rule%/*}" -j ACCEPT >/dev/null 2>&1 </dev/null &&
            nzu_setup_removed "the iptables rule allowing $nzu_rule"
          ;;
        "cli-plugin docker-compose " | "cli-plugin docker-buildx ")
          [ -f "$NZU_CLI_PLUGINS/$nzu_what" ] && rm -f "$NZU_CLI_PLUGINS/$nzu_what" &&
            nzu_setup_removed "the Docker CLI plugin $nzu_what"
          ;;
      esac
    done <"$NZU_SETUP_ADDED"
    [ -z "$nzu_reload" ] || firewall-cmd --reload >/dev/null 2>&1 </dev/null
    # The folders it made for the plugins, once nothing else is in them.
    if grep -qx "folder $NZU_CLI_PLUGINS" "$NZU_SETUP_ADDED"; then rmdir "$NZU_CLI_PLUGINS" 2>/dev/null; fi
    if grep -qx "folder ${NZU_CLI_PLUGINS%/*}" "$NZU_SETUP_ADDED"; then rmdir "${NZU_CLI_PLUGINS%/*}" 2>/dev/null; fi
    # Done: the rules and plugins it listed are marked, so no later pass removes them again.
    if sed -e 's/^ *firewall /done &/' -e 's/^ *cli-plugin /done &/' "$NZU_SETUP_ADDED" \
      >"$NZU_SETUP_ADDED.nearzero-new" 2>/dev/null; then
      mv -f "$NZU_SETUP_ADDED.nearzero-new" "$NZU_SETUP_ADDED" 2>/dev/null
    fi
    rm -f "$NZU_SETUP_ADDED.nearzero-new"
  fi
  for nzu_what in $NZU_SETUP_PLUGINS; do
    case "$nzu_what" in
      docker-compose | docker-buildx)
        [ -f "$NZU_CLI_PLUGINS/$nzu_what" ] && rm -f "$NZU_CLI_PLUGINS/$nzu_what" &&
          nzu_setup_removed "the Docker CLI plugin $nzu_what"
        ;;
    esac
  done
  if [ -e "$NZU_SSHD_CONFIG.nearzero-backup" ]; then
    rm -f "$NZU_SSHD_CONFIG.nearzero-backup" && nzu_setup_removed "the SSH configuration backup ($NZU_SSHD_CONFIG.nearzero-backup)"
  fi
  rm -f "$NZU_SSHD_CONFIG.nearzero-new"
  if [ -e "$NZU_DOCKERD_LOG" ]; then
    rm -f "$NZU_DOCKERD_LOG" && nzu_setup_removed "Nearzero's Docker daemon log ($NZU_DOCKERD_LOG)"
  fi
  return 0
}
# <<< NEARZERO_SETUP_ADDED

# Text from the control plane, its database or a runner, as printed here (spec 32.23b): control
# characters (C0, DEL, C1) become spaces or go, and so do the marks that reorder text, so a name
# can't move the cursor, recolor the terminal or hide what follows it.
nzu_clean() {
  # shellcheck disable=SC2034
  local LC_ALL=C text="$1"
  text="${text//[$'\001'-$'\037'$'\177']/ }"
  text="${text//$'\302'[$'\200'-$'\237']/}"
  text="${text//$'\342\200'[$'\216'$'\217'$'\252'-$'\256']/}"
  text="${text//$'\342\201'[$'\246'-$'\251']/}"
  text="${text//$'\330\234'/}"
  printf '%s' "$text"
}

# Whether a folder holds Nearzero's files: a settings file with Nearzero's settings, or 1.0's
# compose file. Only such a folder is ever deleted in place of /opt/nearzero (B2-26).
nzu_nearzero_folder() {
  grep -q '^NEARZERO_[A-Z0-9_]*=' "$1/.env" 2>/dev/null && return 0
  grep -qx 'name: nearzero1' "$1/compose.yml" 2>/dev/null
}

# Whether $NZU_DIR is Nearzero 1.0's: its settings or compose file, or the log of a first install
# that stopped before writing them. Another folder there is never removed as 1.0's.
nzu_own_folder() {
  nzu_nearzero_folder "$NZU_DIR" && return 0
  grep -q '^=== Nearzero installer ' "$NZU_DIR/install.log" 2>/dev/null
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
  for line in "$@"; do
    printf '%s\n' "$line" >&2
    [ "$NZU_SERVER_DELETE" != 1 ] || printf 'nzu-delete-refused=%s\n' "$line"
  done
  exit 1
}

# Nearzero's server delete (spec 32.28e) runs this uninstaller on the server over SSH with
# --server-delete: it removes nothing from the Nearzero host, and writes what it removed and kept
# in lines Nearzero reads (nzu-delete=…, nzu-delete-removed=…, nzu-delete-kept=…,
# nzu-delete-refused=…).
NZU_SERVER_DELETE=0

nzu_delete_line() {
  [ "$NZU_SERVER_DELETE" = 1 ] || return 0
  printf 'nzu-delete%s\n' "$1"
}

# Whether this machine runs Nearzero's control plane: its install folder, or a container carrying
# the control plane's label on this Docker, whatever its name.
nzu_control_plane_here() {
  nzu_is_host && return 0
  nzu_has docker && [ -n "$(docker ps -aq --filter label=dev.nearzero.component=control 2>/dev/null)" ]
}

# --apps=a,b and --setup-plugins=docker-compose,docker-buildx, from Nearzero's server delete: only
# names written as Nearzero writes them are taken.
nzu_take_apps() {
  local app
  for app in ${1//,/ }; do
    case "$app" in [a-z]*) ;; *) continue ;; esac
    case "$app" in *[!a-z0-9-]*) continue ;; esac
    [ "${#app}" -le 63 ] || continue
    NZU_APPS=$(nzu_add "$NZU_APPS" "$app")
  done
}

nzu_take_setup_plugins() {
  local plugin
  for plugin in ${1//,/ }; do
    case "$plugin" in docker-compose | docker-buildx) NZU_SETUP_PLUGINS=$(nzu_add "$NZU_SETUP_PLUGINS" "$plugin") ;; esac
  done
}

# What a server delete removed and kept, for Nearzero to show (spec 32.28e).
nzu_delete_report() {
  local docker_ok="$1" leftover="$2" line
  [ "$NZU_SERVER_DELETE" = 1 ] || return 0
  nzu_delete_line "=removed"
  [ "$docker_ok" != 1 ] || nzu_delete_line "-removed=Nearzero's containers, volumes, networks and images, and the build cache its builds made"
  while IFS= read -r line; do
    [ -z "$line" ] || nzu_delete_line "-removed=$line"
  done <<<"$NZU_SETUP_REMOVED"
  nzu_delete_line "-removed=the runner and its service, and Nearzero's folders and files"
  while IFS= read -r line; do
    [ -z "$line" ] || nzu_delete_line "-kept=the image $line, which was on this server before Nearzero, or something else still uses it"
  done <<<"$leftover"
  while IFS= read -r line; do
    line="${line#  }"
    [ -z "$line" ] || nzu_delete_line "-kept=the volume $line, which something else still uses"
  done <<<"$NZU_KEPT_VOLUMES"
  while IFS= read -r line; do
    line="${line#  }"
    [ -z "$line" ] || nzu_delete_line "-kept=the volume $line, named like a build cache of Nearzero's but for an app Nearzero didn't run on this server"
  done <<<"$NZU_KEPT_UNKNOWN_CACHES"
  [ -z "$NZU_KEPT_DIR" ] || nzu_delete_line "-kept=$NZU_KEPT_DIR, which holds files that aren't Nearzero's"
  return 0
}

nzu_compose() {
  docker compose --project-directory "$NZU_DIR" --file "$NZU_DIR/compose.yml" --env-file "$NZU_DIR/.env" "$@"
}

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

# The apps Nearzero ran on this server (spec 32.28f): a folder each in the runner's work folders
# (<work>/apps/<app>, one per app it built from source). Read once, before the runner's state
# goes.
NZU_APPS=""
NZU_APPS_READ=0

nzu_read_apps() {
  local work folder
  [ "$NZU_APPS_READ" = 1 ] && return 0
  NZU_APPS_READ=1
  while IFS= read -r work; do
    for folder in "$work"/apps/*/; do
      [ -d "$folder" ] || continue
      folder="${folder%/}"
      NZU_APPS=$(nzu_add "$NZU_APPS" "${folder##*/}")
    done
  done < <(nzu_work_dirs)
  return 0
}

# An app's name as pack writes it in a cache's name: aux, com, con, lpt, nul and prn spelled with
# underscores, in that order (packVolumeText in packages/shared build-rules.ts).
nzu_pack_text() {
  printf '%s' "$1" | sed 's/aux/a_u_x/g; s/com/c_o_m/g; s/con/c_o_n/g; s/lpt/l_p_t/g; s/nul/n_u_l/g; s/prn/p_r_n/g'
}

# Whether a cache named like pack's for a Nearzero image is for one of the apps Nearzero ran here.
nzu_pack_cache_known() {
  local volume="$1" app rest
  for app in $NZU_APPS; do
    case "$app" in [a-z]*) ;; *) continue ;; esac
    case "$app" in *[!a-z0-9-]*) continue ;; esac
    rest="${volume#pack-cache-nearzero_"$(nzu_pack_text "$app")"_}"
    [ "$rest" != "$volume" ] || continue
    printf '%s\n' "$rest" | grep -Eqx '[0-9a-f]{8}-[0-9a-f]{12}\.launch' && return 0
  done
  return 1
}

# pack's own caches for Nearzero's images (NZU_PACK_CACHE), by name, for the apps Nearzero ran
# here; with "unknown", those named so for an app Nearzero doesn't know, which stay.
nzu_pack_caches() {
  local volume
  for volume in $(docker volume ls -q 2>/dev/null | grep -E "$NZU_PACK_CACHE"); do
    if nzu_pack_cache_known "$volume"; then
      [ "${1:-}" = unknown ] || printf '%s\n' "$volume"
    else
      [ "${1:-}" != unknown ] || printf '%s\n' "$volume"
    fi
  done
}

# Anything of Nearzero 1.0's on this server, server setup's own files included (even after a
# setup that stopped early, spec 32.23b), the runner an update kept or left half-way (spec
# 32.25), and pack's caches for its images left by an earlier uninstall (spec 32.24).
nzu_anything_installed() {
  local path
  nzu_own_folder && return 0
  for path in "$NZU_ETC" "$NZU_BIN" "$NZU_RUNNER_BIN" "$NZU_RUNNER_BIN.previous" "$NZU_RUNNER_BIN.new" \
    "$NZU_RUNNER_STATE_DIR" "$NZU_SETUP_DIR" "$NZU_LIB_DIR" "$NZU_SSHD_CONFIG.nearzero-backup" \
    "$NZU_DOCKERD_LOG"; do
    [ -e "$path" ] && return 0
  done
  if nzu_docker; then
    nzu_read_apps
    [ -n "$(nzu_ids container)$(nzu_ids volume)$(nzu_ids network)$(nzu_pack_caches)" ] && return 0
  fi
  return 1
}

nzu_confirm() {
  local answer nothing="nothing was removed"
  [ "$NZU_LEGACY_REMOVED" = 1 ] && nothing="Nearzero 1.x wasn't removed"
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
  if [ "$NZU_LEGACY_REMOVED" = 1 ]; then nzu_say "Nearzero 1.x wasn't removed."; else nzu_say "Nothing was removed."; fi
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
  for name in $NZU_LEGACY_CONTAINER_LABELS $NZU_LEGACY_SERVICE_LABELS $NZU_LEGACY_VOLUMES $NZU_LEGACY_NETWORKS $NZU_LEGACY_FOLDERS $NZU_LEGACY_COMMAND; do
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

# Waits up to a minute for containers to be gone (Swarm stops a service's tasks on its own).
nzu_wait_gone() {
  local waited=0 id left
  while [ "$waited" -lt 60 ]; do
    left=""
    for id in "$@"; do
      docker inspect --type container "$id" >/dev/null 2>&1 && left=1
    done
    [ -z "$left" ] && return 0
    sleep 1
    waited=$((waited + 1))
  done
  return 1
}

# Removes what nzu_legacy_inventory found, and nothing else.
NZU_LEGACY_KEPT=""
NZU_LEGACY_REMOVED=0

nzu_remove_legacy() {
  local id waited volume network left="" users folder left_swarm=0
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
      left_swarm=1
      # A worker's tasks go as it leaves; any still here go now.
      if [ -n "$NZU_LEGACY_TASKS" ]; then
        # shellcheck disable=SC2086
        nzu_wait_gone $NZU_LEGACY_TASKS ||
          docker rm --force --volumes $NZU_LEGACY_TASKS >/dev/null 2>&1
      fi
      # The bridge Docker made for the Swarm stays after leaving it; it goes too unless a
      # container still uses it. Only on leaving: a server that stays keeps it.
      if docker network inspect docker_gwbridge >/dev/null 2>&1 &&
        [ -z "$(docker network inspect --format '{{range $id, $c := .Containers}}{{$id}} {{end}}' docker_gwbridge 2>/dev/null | tr -d ' ')" ]; then
        docker network rm docker_gwbridge >/dev/null 2>&1 || true
      fi
    else
      NZU_LEGACY_KEPT="$NZU_LEGACY_KEPT
  this server's place in its Swarm (docker swarm leave --force failed)"
    fi
  fi
  # A worker that stays in its Swarm keeps 0.1.x's tasks: the Swarm's manager runs them here
  # until 0.1.x's services are removed there, so they are named.
  if [ "$left_swarm" = 0 ] && [ -z "$NZU_LEGACY_SERVICES" ] && [ -n "$NZU_LEGACY_TASKS" ]; then
    left=""
    for id in $NZU_LEGACY_TASKS; do
      left="$left$(docker inspect --type container --format ' {{.Name}}' "$id" 2>/dev/null | tr -d /)"
    done
    # shellcheck disable=SC2086
    [ -z "$left" ] || NZU_LEGACY_KEPT="$NZU_LEGACY_KEPT
  the Swarm tasks $(nzu_join $left), which the Swarm's manager runs here until 0.1.x's services are removed there"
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

  # Its files stay while its containers or services do (a worker's tasks, once it left).
  left=""
  for id in $NZU_LEGACY_CONTAINERS $([ "$left_swarm" = 1 ] && printf '%s' "$NZU_LEGACY_TASKS"); do
    left="$left$(docker inspect --type container --format ' {{.Name}}' "$id" 2>/dev/null | tr -d /)"
  done
  for id in $NZU_LEGACY_SERVICES; do
    left="$left$(docker service inspect --format ' {{.Spec.Name}}' "$id" 2>/dev/null)"
  done
  [ -z "$left" ] || nzu_die "Some of Nearzero 0.1.x's containers or Swarm services couldn't be removed, so its files were kept:$left." \
    "Remove them, then run this uninstaller again."
  # Database dumps in its folder are kept, as 1.0's are.
  for folder in $NZU_LEGACY_FOLDERS; do
    case "$folder" in
      "$NZU_DIR" | "$NZU_DEFAULT_DIR")
        nzu_keep_backups "$folder" || nzu_die "The database dumps in $folder couldn't be moved to $NZU_KEEP_DIR, so Nearzero 0.1.x's files were kept. Copy them somewhere safe, then run this uninstaller again."
        ;;
    esac
  done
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
  # With the runner an update kept and one it left half-way (spec 32.25), so none comes back.
  rm -f "$NZU_RUNNER_BIN" "$NZU_RUNNER_BIN.previous" "$NZU_RUNNER_BIN.new"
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

# Moves the database dumps `nearzero backup-db` left in a folder ($NZU_DIR when none is named)
# out of the way (B2-08).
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
  for dump in "${1:-$NZU_DIR}"/nearzero-db-*.sql; do
    [ -f "$dump" ] || continue
    if [ -z "$NZU_KEPT_BACKUPS" ]; then
      mkdir -p "$NZU_KEEP_DIR" && chmod 0700 "$NZU_KEEP_DIR" || return 1
    fi
    mv -f "$dump" "$NZU_KEEP_DIR/" || return 1
    NZU_KEPT_BACKUPS="$NZU_KEPT_BACKUPS $NZU_KEEP_DIR/${dump##*/}"
  done
  return 0
}

# Nearzero's files, on the host and on servers set up from it (B2-23). $NZU_DIR goes only when it
# is Nearzero's (or empty); a folder of someone else's there is kept and named.
NZU_KEPT_DIR=""

# Automatic security updates (spec 46.2): the daily timer on the Red Hat family, and the files
# Nearzero wrote for apt and needrestart. The server goes back to its own update settings; the
# packages it installed (unattended-upgrades) stay.
nzu_remove_security_updates() {
  local unit=nearzero-security-updates
  if nzu_has systemctl && [ -d /run/systemd/system ] && [ -f "/etc/systemd/system/$unit.timer" ]; then
    systemctl disable --now "$unit.timer" >/dev/null 2>&1 || true
    systemctl stop "$unit.service" >/dev/null 2>&1 || true
  fi
  rm -f "/etc/systemd/system/$unit.timer" "/etc/systemd/system/$unit.service" \
    /etc/apt/apt.conf.d/zz-nearzero-security-updates /etc/needrestart/conf.d/52nearzero.conf
  if nzu_has systemctl && [ -d /run/systemd/system ]; then
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
}

nzu_remove_files() {
  nzu_remove_security_updates
  if nzu_own_folder || [ -z "$(ls -A "$NZU_DIR" 2>/dev/null)" ]; then
    rm -rf "$NZU_DIR"
  else
    NZU_KEPT_DIR="$NZU_DIR"
  fi
  rm -rf "$NZU_ETC" "$NZU_RUNNER_STATE_DIR" "$NZU_SETUP_DIR" "$NZU_LIB_DIR"
  rm -f "$NZU_BIN" "$NZU_RUNNER_BIN" "$NZU_RUNNER_BIN.previous" "$NZU_RUNNER_BIN.new" \
    "$NZU_RUNNER_LOG" "$NZU_RUNNER_PID"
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

# pack's caches kept because something else still uses them, one line each, and those named like
# Nearzero's for an app it didn't run here (spec 32.28f).
NZU_KEPT_VOLUMES=""
NZU_KEPT_UNKNOWN_CACHES=""

nzu_remove_docker_objects() {
  local ids projects project volume users
  # The apps whose pack caches are Nearzero's, before the runner's state volume goes.
  nzu_read_apps
  projects=$(nzu_stack_projects)
  if [ -f "$NZU_DIR/compose.yml" ] && [ -f "$NZU_DIR/.env" ]; then
    nzu_compose --profile '*' down --volumes --timeout 30 >/dev/null 2>&1 </dev/null
  fi
  ids=$(nzu_ids container)
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker rm --force --volumes $ids >/dev/null 2>&1
  ids=$(nzu_ids volume)
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker volume rm --force $ids >/dev/null 2>&1
  # pack's own caches for Nearzero's images, once its containers are gone; one a container that
  # isn't Nearzero's uses stays, and is named.
  for volume in $(nzu_pack_caches); do
    users=$(docker ps -a --filter "volume=$volume" --format '{{.Names}}' 2>/dev/null | tr '\n' ' ')
    if [ -n "$users" ] || ! docker volume rm "$volume" >/dev/null 2>&1; then
      # shellcheck disable=SC2086
      NZU_KEPT_VOLUMES="$NZU_KEPT_VOLUMES
  $volume${users:+, used by $(nzu_join $users)}"
    fi
  done
  for volume in $(nzu_pack_caches unknown); do
    NZU_KEPT_UNKNOWN_CACHES="$NZU_KEPT_UNKNOWN_CACHES
  $volume"
  done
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
  nzu_read_apps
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

# Adds a "<name>\t<address>" line, both cleaned, to NZU_SERVERS_CONNECTED or NZU_SERVERS_OFFLINE.
nzu_server_line() {
  local line
  line="$(nzu_clean "$2")"$'\t'"$(nzu_clean "$3")"$'\n'
  if [ "$1" = connected ]; then
    NZU_SERVERS_CONNECTED="$NZU_SERVERS_CONNECTED$line"
  else
    NZU_SERVERS_OFFLINE="$NZU_SERVERS_OFFLINE$line"
  fi
}

# Asks the control plane which servers it manages. Fails when it can't be asked.
nzu_servers_list() {
  local answer kind state name address
  NZU_SERVERS_CONNECTED="" NZU_SERVERS_OFFLINE=""
  nzu_control_running || return 1
  answer=$(nzu_control servers-uninstall list </dev/null 2>/dev/null) || return 1
  while IFS=$'\t' read -r kind state name address; do
    [ "$kind" = server ] && [ -n "$name" ] || continue
    nzu_server_line "$state" "$name" "$address"
  done <<<"$answer"
  return 0
}

# The servers, read from the control plane's database when the control plane can't be asked
# (spec 32.23b): the same ones `servers-uninstall list` names (apps/control/src/server-setup/
# uninstall-servers.ts), those with a runner and those setup signed in to, by name.
NZU_SERVERS_SQL="select regexp_replace(s.name, '[[:cntrl:]]+', ' ', 'g') as name, regexp_replace(s.address, '[[:cntrl:]]+', ' ', 'g') as address from server s where s.host_key_fingerprint is not null or exists (select 1 from runner r where r.server_id = s.id and r.revoked_at is null) order by s.name, s.id"
# 1 when this run started the database, which is stopped again if the uninstall goes no further.
NZU_DATABASE_STARTED=0

nzu_database_running() {
  [ "$(docker inspect --format '{{.State.Running}}' "$NZU_DATABASE" 2>/dev/null)" = true ]
}

# Starts the bundled database alone, if it must, and waits until it answers.
nzu_database_up() {
  local waited=0
  if ! nzu_database_running; then
    if docker inspect --type container "$NZU_DATABASE" >/dev/null 2>&1; then
      docker start "$NZU_DATABASE" >/dev/null 2>&1 || return 1
    elif [ -f "$NZU_DIR/compose.yml" ] && [ -f "$NZU_DIR/.env" ]; then
      nzu_compose --profile database up --detach --no-deps postgres >/dev/null 2>&1 </dev/null || return 1
    else
      return 1
    fi
    NZU_DATABASE_STARTED=1
  fi
  until docker exec "$NZU_DATABASE" pg_isready -q -U nearzero -d nearzero >/dev/null 2>&1; do
    [ "$waited" -lt 60 ] || return 1
    sleep 1
    waited=$((waited + 1))
  done
}

nzu_servers_from_database() {
  local answer kind state name address
  NZU_SERVERS_CONNECTED="" NZU_SERVERS_OFFLINE=""
  if grep -q '^NEARZERO_DATA_MODE=external' "$NZU_DIR/.env" 2>/dev/null; then
    # An external database: a one-off control plane container asks it.
    answer=$(nzu_compose run --rm --no-deps -T --entrypoint nearzero-control control servers-uninstall list </dev/null 2>/dev/null) ||
      return 1
    while IFS=$'\t' read -r kind state name address; do
      [ "$kind" = server ] && [ -n "$name" ] || continue
      nzu_server_line offline "$name" "$address"
    done <<<"$answer"
    return 0
  fi
  nzu_database_up || return 1
  answer=$(docker exec "$NZU_DATABASE" psql -X -q -A -t -F $'\t' -v ON_ERROR_STOP=1 -U nearzero -d nearzero \
    -c "$NZU_SERVERS_SQL" </dev/null 2>/dev/null) || return 1
  while IFS=$'\t' read -r name address; do
    [ -n "$name" ] || continue
    nzu_server_line offline "$name" "$address"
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

nzu_ask() {
  local answer
  (exec 3</dev/tty) 2>/dev/null || return 1
  printf '%s [y/N] ' "$1" >/dev/tty
  IFS= read -r answer </dev/tty || answer=""
  case "$answer" in
    y | Y | yes | Yes | YES) return 0 ;;
  esac
  return 1
}

nzu_confirm_servers() {
  (exec 3</dev/tty) 2>/dev/null || return 1
  printf '%s\n' \
    "Remove Nearzero from these servers too? Each one's runner deletes what Nearzero created there," \
    "data included: its apps, databases, router, DNS server, volumes and files, then itself." >/dev/tty
  nzu_ask "Remove Nearzero from these servers?"
}

# Before the control plane goes: lists the servers whose runner is connected, asks to remove
# Nearzero from them too (yes with --yes), has each runner tear down what Nearzero created on
# its server and waits for each result. --keep-servers skips this. A server that is offline or
# fails is named with the command to run on it.
nzu_servers_step() {
  local yes="$1" keep="$2" kind state name address message
  nzu_docker && nzu_is_host || return 0
  if ! nzu_servers_list; then
    nzu_servers_unreachable "$yes" "$keep"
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
    name=$(nzu_clean "$name") address=$(nzu_clean "$address") message=$(nzu_clean "$message")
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

# The control plane isn't running or didn't answer, so no runner can be reached from here (spec
# 32.23b). Its servers are read from its database before that goes and named, each with the
# command that removes Nearzero there. When they can't be read at all, it says so and asks before
# going on (--yes goes on; --keep-servers was asked to leave them anyway).
nzu_servers_unreachable() {
  local yes="$1" keep="$2"
  if nzu_servers_from_database; then
    [ -n "$NZU_SERVERS_OFFLINE" ] || return 0
    if [ "$keep" = 1 ]; then
      nzu_servers_leave "$NZU_SERVERS_OFFLINE" ", kept with --keep-servers"
      return 0
    fi
    nzu_say ""
    nzu_say "Nearzero's control plane isn't running, so it can't remove Nearzero from the servers it manages:"
    nzu_servers_named "$NZU_SERVERS_OFFLINE" ""
    nzu_say "To remove Nearzero from one, run this on that server: $NZU_COMMAND_URL"
    nzu_servers_leave "$NZU_SERVERS_OFFLINE" ""
    return 0
  fi
  NZU_SERVERS_LEFT="  any server Nearzero manages: they couldn't be listed, since its control plane isn't running and its database couldn't be read"$'\n'
  [ "$keep" = 1 ] && return 0
  nzu_say ""
  nzu_say "Nearzero's control plane isn't running and its database couldn't be read, so the servers it"
  nzu_say "manages couldn't be listed, and Nearzero stays on them. To remove it from one, run this on"
  nzu_say "that server: $NZU_COMMAND_URL"
  if [ "$yes" = 1 ]; then
    nzu_say "Going on with --yes."
    return 0
  fi
  nzu_ask "Remove Nearzero from this server anyway?" && return 0
  [ "$NZU_DATABASE_STARTED" = 1 ] && docker stop "$NZU_DATABASE" >/dev/null 2>&1
  if [ "$NZU_LEGACY_REMOVED" = 1 ]; then nzu_say "Nearzero 1.x wasn't removed."; else nzu_say "Nothing was removed."; fi
  exit 1
}

# The servers Nearzero stays on, each with the one command that removes it there.
nzu_servers_left_note() {
  [ -n "$NZU_SERVERS_LEFT" ] || return 0
  nzu_say ""
  nzu_say "Nearzero is still on these servers:"
  printf '%s' "$NZU_SERVERS_LEFT"
  nzu_say "To remove it from one, run this on that server: $NZU_COMMAND_URL"
}

# What server setup added here that went too, and what to do about saved iptables rules.
nzu_setup_added_note() {
  [ -n "$NZU_SETUP_REMOVED" ] || return 0
  nzu_say ""
  nzu_say "Removed what server setup added here:"
  printf '%s' "$NZU_SETUP_REMOVED" | sed '/^$/d; s/^/  /'
  case "$NZU_SETUP_REMOVED" in
    *"the iptables rule"*)
      nzu_say "  (from the running iptables rules: if you saved them with your distribution's tool, save them again)"
      ;;
  esac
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
      # For Nearzero's server delete (spec 32.28e).
      --server-delete) NZU_SERVER_DELETE=1 ;;
      --apps=*) nzu_take_apps "${argument#--apps=}" ;;
      --setup-plugins=*) nzu_take_setup_plugins "${argument#--setup-plugins=}" ;;
      -h | --help)
        nzu_say "Usage: $NZU_COMMAND_URL [-s -- [--yes] [--remove-0.1.x] [--keep-servers]]"
        nzu_say "  --yes           Remove Nearzero without the questions. On the Nearzero host this also removes"
        nzu_say "                  Nearzero from every connected server it manages, unless --keep-servers is"
        nzu_say "                  given. Never removes Nearzero 0.1.x."
        nzu_say "  --remove-0.1.x  Remove Nearzero 0.1.x, when it is on the server, without its question."
        nzu_say "  --keep-servers  Leave Nearzero on the servers it manages (on the Nearzero host)."
        exit 0
        ;;
      *) nzu_die "Unknown option: $argument. The options are --yes, --remove-0.1.x and --keep-servers." ;;
    esac
  done
  [ "$(id -u)" = 0 ] || nzu_die "Run the uninstaller as root: $NZU_COMMAND_URL"
  nzu_choose_dir

  # A server delete never removes anything from the Nearzero host (spec 32.28e): a server that is
  # the same machine keeps everything.
  if [ "$NZU_SERVER_DELETE" = 1 ] && nzu_control_plane_here; then
    nzu_say "This server is also the Nearzero host, so nothing was removed from it."
    nzu_delete_line "=host"
    exit 0
  fi

  # Server setup reads 0.1.x's parts with these same rules, changing nothing (spec 32.10).
  if [ "$list_legacy" = 1 ]; then
    nzu_legacy_inventory
    nzu_legacy_list
    exit 0
  fi

  if [ "$only_legacy" = 0 ] && ! nzu_anything_installed; then
    # Only 0.1.x's things may be left, with no files of 1.0's.
    nzu_legacy_inventory
    if [ -z "$NZU_LEGACY_FOUND" ]; then
      nzu_say "Nearzero isn't installed on this server, so nothing was removed."
      if [ "$NZU_SERVER_DELETE" = 1 ]; then
        # What an older setup added may still be there (spec 32.28e).
        nzu_remove_setup_added
        nzu_delete_line "=none"
        while IFS= read -r argument; do
          [ -z "$argument" ] || nzu_delete_line "-removed=$argument"
        done <<<"$NZU_SETUP_REMOVED"
      fi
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
  # A server delete never removes 0.1.x, whose apps and data it would delete with it.
  if [ -n "$NZU_LEGACY_FOUND" ] && [ "$NZU_SERVER_DELETE" = 1 ]; then
    nzu_die "Nearzero 0.1.x is on this server too, so nothing was removed." \
      "Run the uninstaller there to remove both: it asks before it removes 0.1.x and its apps and data."
  fi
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
      nzu_say "Install the latest Nearzero with: $NZU_INSTALL_COMMAND"
      exit 0
    fi
    nzu_say ""
    nzu_say "Nearzero 1.x is on this server too."
  elif [ "$remove_legacy" = 1 ] || [ "$only_legacy" = 1 ]; then
    nzu_say "Nearzero 0.1.x isn't on this server."
  fi
  # Removing only 0.1.x (server setup's "Remove 0.1.x from this server"): 1.0 stays as it is.
  [ "$only_legacy" = 0 ] || exit 0
  [ "$yes" = 1 ] || nzu_confirm
  # The servers it manages, before the control plane and its database go (spec 32.10, 32.23b).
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
  # What server setup added, read from its list before that goes with /var/lib/nearzero.
  nzu_remove_setup_added
  nzu_remove_files
  printf '%s Removed Nearzero\n' "$NZU_MARK_OK"

  nzu_setup_added_note
  nzu_kept_backups_note
  if [ -n "$NZU_KEPT_DIR" ]; then
    nzu_say ""
    nzu_say "$NZU_KEPT_DIR was kept: it holds files that aren't Nearzero's."
  fi
  nzu_say ""
  nzu_say "Left in place: Docker and the Docker group, and what server setup changed that the server may"
  nzu_say "rely on (a swap file, rclone, the hardened SSH settings). External databases weren't touched."
  nzu_servers_left_note
  local leftover
  # shellcheck disable=SC2086
  leftover=$(printf '%s\n' $left_before $NZU_KEPT_IMAGES | sed '/^$/d' | sort -u)
  if [ -n "$leftover" ]; then
    nzu_say "These images were kept because they were on this server before Nearzero, or something"
    nzu_say "else still uses them:"
    printf '%s\n' "$leftover" | sed 's/^/  /'
  fi
  if [ -n "$NZU_KEPT_VOLUMES" ]; then
    nzu_say "These build cache volumes pack made for Nearzero were kept because something else still"
    nzu_say "uses them:$NZU_KEPT_VOLUMES"
  fi
  if [ -n "$NZU_KEPT_UNKNOWN_CACHES" ]; then
    nzu_say "These volumes are named like build caches pack made for Nearzero, but for apps Nearzero"
    nzu_say "didn't run here, so they were kept:$NZU_KEPT_UNKNOWN_CACHES"
  fi
  nzu_delete_report "$docker_ok" "$leftover"
}

main "$@"
