# A stand-in Docker for a server still running Nearzero 0.1.x (spec 32.8), for the uninstaller's
# tests in commands.test.ts, read from tables the test sets:
#   CONTAINERS  id|name|project|working folder|edition|component|dns-owner|Swarm service id|volumes|
#               bind mounts|Compose files (lists comma-separated)
#   SERVICES    id|name|stack|edition|networks|volumes|configs
#   NETWORKS    name|id|scope|project|edition
#   VOLUMES     name|Compose project|Swarm stack|edition|managed (volumes no container may use)
#   SWARM       "active|true" on a manager, "active|false" on a worker; CONFIGS: ids
#   NODES       this server first, then the others, each "id" or "id:Down"
# It answers only the templates the scripts send, field names as the Docker CLI's typed answers
# have them (.ID, never .Id): a template it doesn't know gets nothing. The real templates run
# against real Docker 28 and 29 daemons in e2e/install/templates.e2e.ts.
# What is removed is remembered under $NZ1_STATE, and every call is written to $NZ1_STATE/calls.
# shellcheck shell=bash disable=SC2034,SC2046,SC2086,SC2317
NZ1_STATE=$(mktemp -d)
VOLUMES="${VOLUMES:-}"
gone() { [ -e "$NZ1_STATE/gone.$1" ]; }
forget() { local x; for x in "$@"; do : >"$NZ1_STATE/gone.$x"; done; }
rows() { printf '%s\n' "$1" | sed '/^$/d'; }
# The service's name, stack and network names, for one of its tasks.
service_of() {
  local id name stack edition networks volumes configs net names=""
  rows "$SERVICES" | while IFS='|' read -r id name stack edition networks volumes configs; do
    [ "$id" = "$1" ] || continue
    for net in $networks; do
      names="${names:+$names,}$(rows "$NETWORKS" | awk -F'|' -v n="$net" '$2 == n { print $1 }')"
    done
    printf '%s|%s|%s\n' "$name" "$stack" "$names"
  done
}
docker() {
  printf '%s\n' "docker $*" >>"$NZ1_STATE/calls"
  local id name project folder edition component owner service volumes binds files stack networks configs scope x self target
  case "$*" in
    "info") return 0 ;;
    "info --format {{.Swarm.LocalNodeState}}|{{.Swarm.ControlAvailable}}") if gone swarm; then echo "inactive|false"; else echo "$SWARM"; fi ;;
    'ps -a --format {{.ID}}|{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}|{{.Label "com.docker.compose.project.config_files"}}|{{.Label "dev.nearzero.edition"}}|{{.Label "dev.nearzero.component"}}|{{.Label "dev.nearzero.dns-owner"}}|{{.Label "com.docker.swarm.service.name"}}|{{.Label "com.docker.stack.namespace"}}|{{.Networks}}')
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes binds files; do
        gone "$id" && continue
        x="||"
        [ -z "$service" ] || x=$(service_of "$service")
        printf '%s|%s|%s|%s|%s|%s|%s|%s|%s\n' "$id" "$name" "$project" "$folder" "$files" "$edition" "$component" "$owner" "$x"
      done ;;
    'ps -a --format {{.Names}}|{{.Label "dev.nearzero.managed"}}|{{.Label "dev.nearzero.component"}}')
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes binds files; do
        gone "$id" || printf '%s||%s\n' "$name" "$component"
      done ;;
    "ps -aq --filter label=com.docker.swarm.service.id="*)
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes binds files; do
        [ "label=com.docker.swarm.service.id=$service" = "$4" ] && ! gone "$id" && ! gone "$service" && echo "$id"
      done ;;
    "ps -a --filter volume="*" --format {{.Names}}")
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes binds files; do
        case ",$volumes," in *",${4#volume=},"*) gone "$id" || echo "$name" ;; esac
      done ;;
    "ps -aq --filter "* | "network ls -q "* | "image ls "*) ;;
    "volume ls -q --filter label=com.docker.compose.project="* | "volume ls -q --filter label=com.docker.stack.namespace="*)
      x="${5#label=}"
      rows "$VOLUMES" | while IFS='|' read -r name project stack edition owner; do
        gone "$name" && continue
        case "$x" in
          "com.docker.compose.project=$project") [ -n "$project" ] && echo "$name" ;;
          "com.docker.stack.namespace=$stack") [ -n "$stack" ] && echo "$name" ;;
        esac
      done ;;
    "volume ls "*) ;;
    "inspect --format {{range .Mounts}}{{.Type}}|{{.Name}}|{{.Source}}{{println}}{{end}} "*)
      target="${!#}"
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes binds files; do
        [ "$id" = "$target" ] || continue
        for x in $(printf '%s' "$volumes" | tr ',' ' '); do printf 'volume|%s|/var/lib/docker/volumes/%s/_data\n' "$x" "$x"; done
        for x in $(printf '%s' "$binds" | tr ',' ' '); do printf 'bind||%s\n' "$x"; done
      done ;;
    "inspect --type container --format "*)
      x="${!#}"
      gone "$x" && return 1
      rows "$CONTAINERS" | while IFS='|' read -r id name project folder edition component owner service volumes binds files; do
        [ "$id" = "$x" ] && echo " /$name"
      done ;;
    "inspect --type container "*)
      x="${!#}"
      gone "$x" && return 1
      rows "$CONTAINERS" | grep -q "^$x|" ;;
    "service ls -q") gone swarm || rows "$SERVICES" | while IFS='|' read -r id x; do gone "$id" || echo "$id"; done ;;
    "service ls --format {{.Name}}") gone swarm || rows "$SERVICES" | while IFS='|' read -r id name x; do gone "$id" || echo "$name"; done ;;
    # Whole ids from shortened ones (the tables' ids are whole already).
    "service inspect --format {{.ID}} "* | "config inspect --format {{.ID}} "* | "secret inspect --format {{.ID}} "*)
      shift 4
      printf '%s\n' "$@" ;;
    'service inspect --format {{.ID}}|{{.Spec.Name}}|{{index .Spec.Labels "com.docker.stack.namespace"}}|{{index .Spec.Labels "dev.nearzero.edition"}}|{{range .Spec.TaskTemplate.Networks}}{{.Target}} {{end}} '*)
      shift 3
      for x in "$@"; do
        rows "$SERVICES" | while IFS='|' read -r id name stack edition networks volumes configs; do
          [ "$id" = "$x" ] && printf '%s|%s|%s|%s|%s \n' "$id" "$name" "$stack" "$edition" "$networks"
        done
      done ;;
    "service inspect --format {{range .Spec.TaskTemplate.ContainerSpec.Mounts}}{{.Type}}|{{.Source}}{{println}}{{end}} "*)
      target="${!#}"
      rows "$SERVICES" | while IFS='|' read -r id name stack edition networks volumes configs; do
        [ "$id" = "$target" ] || continue
        for x in $(printf '%s' "$volumes" | tr ',' ' '); do printf 'volume|%s\n' "$x"; done
      done ;;
    "service inspect --format {{range .Spec.TaskTemplate.ContainerSpec.Configs}}"*)
      x="${!#}"
      rows "$SERVICES" | while IFS='|' read -r id name stack edition networks volumes configs; do
        [ "$id" = "$x" ] && printf '%s ' $(printf '%s' "$configs" | tr ',' ' ')
      done ;;
    "service inspect --format  {{.Spec.Name}} "*)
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
    # Leaving the Swarm removes its tasks on this server.
    "swarm leave --force")
      forget swarm $(rows "$CONTAINERS" | awk -F'|' '$8 != "" { print $1 }') ;;
    "node ls --format {{.Self}}|{{.Status}}")
      self=true
      for x in $NODES; do
        case "$x" in *:Down) printf '%s|Down\n' "$self" ;; *) printf '%s|Ready\n' "$self" ;; esac
        self=false
      done ;;
    "config ls -q") printf '%s\n' $CONFIGS ;;
    "secret ls -q") ;;
    "network ls --filter label=com.docker.compose.project="*" --format {{.Name}}")
      rows "$NETWORKS" | while IFS='|' read -r name id scope project edition; do
        [ "label=com.docker.compose.project=$project" = "$4" ] && ! gone "$name" && echo "$name"
      done ;;
    "network inspect "*)
      x="${!#}"
      gone "$x" && return 1
      gone swarm && [ "$(rows "$NETWORKS" | grep "^$x|" | cut -d'|' -f3)" = swarm ] && return 1
      rows "$NETWORKS" | grep -q "^$x|" || return 1
      case "$*" in
        "network inspect --format {{.ID}} $x") rows "$NETWORKS" | grep "^$x|" | cut -d'|' -f2 ;;
        "network inspect --format {{.Scope}} $x") rows "$NETWORKS" | grep "^$x|" | cut -d'|' -f3 ;;
        "network inspect --format {{index .Labels \"dev.nearzero.edition\"}} $x") rows "$NETWORKS" | grep "^$x|" | cut -d'|' -f5 ;;
      esac ;;
    "network rm "*) forget "$3" ;;
    'volume inspect --format {{index .Labels "dev.nearzero.edition"}}|{{index .Labels "dev.nearzero.managed"}} '*)
      rows "$VOLUMES" | while IFS='|' read -r name project stack edition owner; do
        [ "$name" = "$5" ] && printf '%s|%s\n' "$edition" "$owner"
      done ;;
    "volume inspect --format "*) ;;
    "volume inspect "*) gone "$3" && return 1; return 0 ;;
    "volume rm "*) forget "$3" ;;
  esac
  return 0
}
calls() { grep -E "$1" "$NZ1_STATE/calls" | sed 's/^docker //'; }
