# A copy of installer/uninstall.sh's NEARZERO_SETUP_ADDED block, which the runner's removal
# script runs (spec 32.23b), so a server loses what setup added however Nearzero is removed from
# it. The runner's image stage holds only runner/ and packages/shared, so the runner keeps this
# copy. Don't edit it here: change uninstall.sh, then run bun installer/scripts/embed.ts (a unit
# test and embed.ts --check fail while the two differ).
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
