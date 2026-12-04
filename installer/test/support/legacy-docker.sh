# A stand-in Docker for a server still running Nearzero 0.1.x (spec 32.8), for the uninstaller's
# tests in commands.test.ts, read from tables the test sets:
#   CONTAINERS  id|name|project|working folder|edition|component|dns-owner|Swarm service|volumes
#   SERVICES    id|name|stack|edition|networks|volumes|configs
#   NETWORKS    name|id|scope|project|edition
#   SWARM       "active|true" on a manager, "active|false" on a worker; NODES and CONFIGS: ids
# What is removed is remembered under $NZ1_STATE, and every call is written to $NZ1_STATE/calls.
# shellcheck shell=bash disable=SC2034,SC2046,SC2086,SC2317
NZ1_STATE=$(mktemp -d)
gone() { [ -e "$NZ1_STATE/gone.$1" ]; }
forget() { local x; for x in "$@"; do : >"$NZ1_STATE/gone.$x"; done; }
rows() { printf '%s\n' "$1" | sed '/^$/d'; }
docker() {
  printf '%s\n' "docker $*" >>"$NZ1_STATE/calls"
  local id name project folder edition component owner service volumes stack networks configs scope x
  case "$*" in
    "info") return 0 ;;
    "info --format "*) if gone swarm; then echo "inactive|false"; else echo "$SWARM"; fi ;;
    "ps -a --format {{.ID}}|"*)
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes; do
        gone "$id" || printf '%s|%s|%s|%s|%s|%s|%s\n' "$id" "$name" "$project" "$folder" "$edition" "$component" "$owner"
      done ;;
    "ps -a --format {{.Names}}|"*)
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes; do
        gone "$id" || printf '%s||%s\n' "$name" "$component"
      done ;;
    "ps -aq --filter label=com.docker.swarm.service.id="*)
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes; do
        [ "label=com.docker.swarm.service.id=$service" = "$4" ] && ! gone "$id" && ! gone "$service" && echo "$id"
      done ;;
    "ps -a --filter volume="*)
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes; do
        case ",$volumes," in *",${4#volume=},"*) gone "$id" || echo "$name" ;; esac
      done ;;
    "ps -aq --filter "* | "volume ls "* | "network ls -q "* | "image ls "*) ;;
    "inspect --format {{range .Mounts}}"*)
      x="${!#}"
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes; do
        [ "$id" = "$x" ] && printf '%s ' $(printf '%s' "$volumes" | tr ',' ' ')
      done ;;
    "inspect --type container --format "*)
      x="${!#}"
      gone "$x" && return 1
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes; do
        [ "$id" = "$x" ] && echo " /$name"
      done ;;
    "service ls -q") gone swarm || rows "$SERVICES" | while IFS='|' read -r id x; do gone "$id" || echo "$id"; done ;;
    "service ls --format "*) gone swarm || rows "$SERVICES" | while IFS='|' read -r id name x; do gone "$id" || echo "$name"; done ;;
    # Whole ids from shortened ones (the tables' ids are whole already).
    "service inspect --format {{.ID}} "* | "config inspect --format {{.ID}} "* | "secret inspect --format {{.ID}} "*)
      shift 4
      printf '%s\n' "$@" ;;
    "service inspect --format {{.ID}}|"*)
      shift 3
      for x in "$@"; do
        rows "$SERVICES" | while IFS='|' read -r id name stack edition networks volumes configs; do
          [ "$id" = "$x" ] && printf '%s|%s|%s|%s|%s \n' "$id" "$name" "$stack" "$edition" "$networks"
        done
      done ;;
    "service inspect --format {{range .Spec.TaskTemplate.ContainerSpec.Mounts}}"*)
      x="${!#}"
      rows "$SERVICES" | while IFS='|' read -r id name stack edition networks volumes configs; do
        [ "$id" = "$x" ] && printf '%s ' $(printf '%s' "$volumes" | tr ',' ' ')
      done ;;
    "service inspect --format {{range .Spec.TaskTemplate.ContainerSpec.Configs}}"*)
      x="${!#}"
      rows "$SERVICES" | while IFS='|' read -r id name stack edition networks volumes configs; do
        [ "$id" = "$x" ] && printf '%s ' $(printf '%s' "$configs" | tr ',' ' ')
      done ;;
    "service inspect --format  {{.Spec.Name}} "* | "service inspect --format {{.Spec.Name}} "*)
      x="${!#}"
      gone "$x" && return 1
      rows "$SERVICES" | while IFS='|' read -r id name x2; do [ "$id" = "$x" ] && echo " $name"; done ;;
    "service rm "*)
      shift 2
      forget "$@"
      # Swarm removes the services' tasks here too.
      for x in "$@"; do
        forget $(rows "$CONTAINERS" | awk -F'|' -v s="$x" '$8 == s { print $1 }')
      done ;;
    "rm --force --volumes "*)
      shift 3
      forget "$@" ;;
    "swarm leave --force") forget swarm ;;
    "node ls -q") printf '%s\n' $NODES ;;
    "config ls -q") printf '%s\n' $CONFIGS ;;
    "secret ls -q") ;;
    "network ls --filter label=com.docker.compose.project="*)
      rows "$NETWORKS" | while IFS='|' read -r name id scope project edition; do
        [ "label=com.docker.compose.project=$project" = "$4" ] && ! gone "$name" && echo "$name"
      done ;;
    "network inspect "*)
      x="${!#}"
      gone "$x" && return 1
      gone swarm && [ "$(rows "$NETWORKS" | grep "^$x|" | cut -d'|' -f3)" = swarm ] && return 1
      rows "$NETWORKS" | grep -q "^$x|" || return 1
      case "$*" in
        *"{{.Id}}"*) rows "$NETWORKS" | grep "^$x|" | cut -d'|' -f2 ;;
        *"{{.Scope}}"*) rows "$NETWORKS" | grep "^$x|" | cut -d'|' -f3 ;;
        *"{{index .Labels"*) rows "$NETWORKS" | grep "^$x|" | cut -d'|' -f5 ;;
      esac ;;
    "network rm "*) forget "$3" ;;
    "volume inspect --format "*) ;;
    "volume inspect "*) gone "$3" && return 1; return 0 ;;
    "volume rm "*) forget "$3" ;;
  esac
  return 0
}
calls() { grep -E "$1" "$NZ1_STATE/calls" | sed 's/^docker //'; }
