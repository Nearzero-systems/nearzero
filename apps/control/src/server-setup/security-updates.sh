# Automatic security updates (spec 46), run as root after server setup's STEP_PRELUDE, with
# nz_mode (check, enable, disable or update) and nz_lists_max_age (seconds) set before it.
# It changes what the mode asks, then checks, printing "::nz::key value" lines that
# apps/control/src/server-setup/security-updates.ts reads:
#   family apt|dnf|other, system NAME, unsupported system|centos|nosystemd, changed on|off, installed N,
#   managed yes|no (apt: Nearzero's settings file is there),
#   automatic on|off, security N, securitypkg NAME, other N, restart yes|no, restartpkg NAME,
#   lastinstalled TIME, and done at the end.
# Docker and what it runs on are never updated, and the server never restarts by itself.

nz_out() { printf '::nz::%s\n' "$*"; }

# Read after every numbered file, the owner's own included, so none turns the restart back on.
NZ_APT_CONF=/etc/apt/apt.conf.d/zz-nearzero-security-updates
NZ_NEEDRESTART_CONF=/etc/needrestart/conf.d/52nearzero.conf
NZ_DNF_SCRIPT=/usr/local/lib/nearzero/security-updates
NZ_DNF_UNIT=/etc/systemd/system/nearzero-security-updates
NZ_LAST=/var/lib/nearzero/security-updates.last
# Never updated automatically: apt's list is unattended-upgrades' Package-Blacklist, whose entries
# match the start of a name (docker-ce covers docker-ce-cli and docker-ce-rootless-extras,
# containerd covers containerd.io); dnf's are excluded by name (docker is Amazon Linux's).
NZ_APT_KEEP="docker-ce docker-buildx-plugin docker-compose-plugin docker.io containerd runc"
NZ_DNF_KEEP="docker-ce docker-ce-cli docker-ce-rootless-extras containerd.io docker-buildx-plugin docker-compose-plugin docker docker-cli moby-engine containerd runc"

nz_systemd() { nz_has systemctl && [ -d /run/systemd/system ]; }

nz_wait_pkg() {
  local waited=0
  while nz_pkg_busy && [ "$waited" -lt 300 ]; do
    [ "$waited" -ne 0 ] || nz_note "Another package job is running; waiting up to 5 minutes for it to finish."
    sleep 5
    waited=$((waited + 5))
  done
}

# The newest kernel installed, when it isn't the one running (and the running one is installed,
# so a kernel the provider boots from outside, as in a container, never counts). Only kernels of
# the running one's kind count: a Raspberry Pi has one for each board installed, and the names
# end in the kind ("-generic", "+rpt-rpi-2712", ".el8_10.x86_64"), which isn't part of the version.
nz_kernel_new=""
nz_kernel_newer() {
  local dir=/lib/modules running name kernels kind version newest
  [ -d "$dir" ] || dir=/usr/lib/modules
  running=$(uname -r)
  [ -d "$dir/$running" ] || return 1
  # One line each: kind, version, name.
  kernels=$(
    for name in "$dir"/*; do
      name=${name##*/}
      if [ "$name" = "$running" ] || [ -e "/boot/vmlinuz-$name" ] || [ -e "$dir/$name/vmlinuz" ]; then
        printf '%s\n' "$name"
      fi
    done | awk '{
      version = $0
      kind = ""
      gsub(/[+](deb|bpo)[0-9.]*/, "", version)
      if (match(version, /[.](el|fc|amzn)[0-9]/)) {
        kind = substr(version, RSTART)
        version = substr(version, 1, RSTART - 1)
        sub(/[0-9]+(_[0-9]+)*/, "", kind)
      } else if (match(version, /[-+][a-z]/)) {
        kind = substr(version, RSTART)
        version = substr(version, 1, RSTART - 1)
      }
      print kind "\t" version "\t" $0
    }'
  )
  kind=$(printf '%s\n' "$kernels" | awk -F'\t' -v name="$running" '$3 == name { print $1 }')
  version=$(printf '%s\n' "$kernels" | awk -F'\t' -v name="$running" '$3 == name { print $2 }')
  newest=$(printf '%s\n' "$kernels" | awk -F'\t' -v kind="$kind" '$1 == kind { print $2 "\t" $3 }' |
    sort -t "$(printf '\t')" -k1,1V | awk 'END { print }')
  [ "${newest%%"$(printf '\t')"*}" != "$version" ] || return 1
  nz_kernel_new=${newest#*"$(printf '\t')"}
}

nz_restart_from_kernel() {
  if nz_kernel_newer; then
    nz_out "restart yes"
    nz_out "restartpkg kernel $nz_kernel_new"
  else
    nz_out "restart no"
  fi
}

# ---- Debian, Ubuntu and their derivatives: unattended-upgrades

nz_apt_installed() {
  local status
  status=$(dpkg-query -W -f='${Status}' "$1" 2>/dev/null || true)
  case "$status" in *" ok installed") return 0 ;; esac
  return 1
}

nz_apt_conf() {
  local tmp item
  tmp=$(mktemp /etc/apt/.nearzero-security-updates.XXXXXX)
  {
    printf '%s\n' "// Written by Nearzero: automatic security updates (spec 46). Turn them on or off on the"
    printf '%s\n' "// server's Security tab in Nearzero, which writes this file again. The server never"
    printf '%s\n' "// restarts by itself and Docker is never updated, so apps keep running."
    # A server can have every daily job of apt's switched off here.
    [ "$1" = 0 ] || printf 'APT::Periodic::Enable "1";\n'
    printf 'APT::Periodic::Update-Package-Lists "1";\n'
    printf 'APT::Periodic::Unattended-Upgrade "%s";\n' "$1"
    printf 'Unattended-Upgrade::Automatic-Reboot "false";\n'
    printf 'Unattended-Upgrade::Package-Blacklist {\n'
    for item in $NZ_APT_KEEP; do printf '  "%s";\n' "$item"; done
    printf '};\n'
  } >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$NZ_APT_CONF"
}

nz_needrestart_conf() {
  [ -d /etc/needrestart ] || return 0
  install -d -m 0755 /etc/needrestart/conf.d
  cat >"$NZ_NEEDRESTART_CONF" <<'NZ_EOF'
# Written by Nearzero: after updates, needrestart never restarts Docker, containerd or
# Nearzero's runner, so apps keep running.
$nrconf{override_rc}{qr(^docker)} = 0;
$nrconf{override_rc}{qr(^containerd)} = 0;
$nrconf{override_rc}{qr(^nearzero)} = 0;
NZ_EOF
}

nz_apt_install_uu() {
  nz_doing "Installing unattended-upgrades"
  nz_pkg apt-get update
  nz_pkg apt-get install -y --no-install-recommends unattended-upgrades
}

nz_apt_enable() {
  nz_apt_installed unattended-upgrades || nz_apt_install_uu
  nz_doing "Turning on daily security updates"
  nz_apt_conf 1
  nz_needrestart_conf
  if nz_systemd; then
    # Some images mask apt's daily jobs, which then can't be enabled.
    systemctl unmask apt-daily.timer apt-daily.service apt-daily-upgrade.timer \
      apt-daily-upgrade.service >/dev/null 2>&1 || true
    systemctl enable --now apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true
  fi
  nz_out "changed on"
}

nz_apt_disable() {
  nz_doing "Turning off daily security updates"
  nz_apt_conf 0
  nz_needrestart_conf
  nz_out "changed off"
}

nz_apt_update() {
  local before after rc=0 uu=""
  # Update now keeps Docker out and services running too, whatever the switch says: Nearzero's
  # file goes in with the setting the server has now.
  if [ ! -f "$NZ_APT_CONF" ]; then
    eval "$(apt-config shell uu APT::Periodic::Unattended-Upgrade)"
    if [ -n "$uu" ] && [ "$uu" != 0 ]; then nz_apt_conf 1; else nz_apt_conf 0; fi
  fi
  nz_needrestart_conf
  if nz_apt_installed unattended-upgrades; then
    nz_doing "Refreshing the package lists"
    nz_pkg apt-get update
  else
    nz_apt_install_uu
  fi
  nz_wait_pkg
  before=$(dpkg-query -W -f='${Package} ${Version}\n' | sort)
  nz_doing "Installing the security updates"
  unattended-upgrade -v || rc=$?
  after=$(dpkg-query -W -f='${Package} ${Version}\n' | sort)
  nz_out "installed $(comm -13 <(printf '%s\n' "$before") <(printf '%s\n' "$after") | awk 'END { print NR }')"
  if [ "$rc" -ne 0 ]; then
    echo "unattended-upgrade stopped with exit code $rc." >&2
    return "$rc"
  fi
}

# apt's daily jobs: one refreshes the lists, the other installs.
nz_apt_timers() {
  local unit
  nz_systemd || return 0
  for unit in apt-daily.timer apt-daily-upgrade.timer; do
    systemctl is-enabled --quiet "$unit" 2>/dev/null || return 1
  done
}

# Of the packages given ("NAME INSTALLED" lines) that an ordinary update waits for, those a
# security update waits for too: apt offers only the newest version, but unattended-upgrades
# installs the security one.
nz_apt_hidden() {
  local name version installed
  [ -n "$1" ] || return 0
  # shellcheck disable=SC2046
  apt-cache madison $(printf '%s\n' "$1" | awk '{ print $1 }') 2>/dev/null |
    awk -F'|' 'index(tolower($3), "security") { gsub(/ /, "", $1); gsub(/ /, "", $2); print $1, $2 }' |
    while read -r name version; do
      installed=$(printf '%s\n' "$1" | awk -v name="$name" '$1 == name { print $2 }')
      if [ -n "$installed" ] && dpkg --compare-versions "$version" gt "$installed"; then
        printf '%s\n' "$name"
      fi
    done | sort -u
}

nz_apt_check() {
  local uu="" all="" stamp age sim list hidden log line when
  eval "$(apt-config shell uu APT::Periodic::Unattended-Upgrade all APT::Periodic::Enable)"
  if nz_apt_installed unattended-upgrades && [ -n "$uu" ] && [ "$uu" != 0 ] && [ "$all" != 0 ] &&
    nz_apt_timers; then
    nz_out "automatic on"
  else
    nz_out "automatic off"
  fi
  # The system's own setting can be on without Nearzero's file, which keeps Docker out.
  if [ -f "$NZ_APT_CONF" ]; then nz_out "managed yes"; else nz_out "managed no"; fi
  stamp=/var/lib/apt/periodic/update-success-stamp
  [ -e "$stamp" ] || stamp=/var/lib/apt/lists
  age=$(($(date +%s) - $(stat -c %Y "$stamp" 2>/dev/null || echo 0)))
  if [ "$age" -gt "$nz_lists_max_age" ]; then
    if nz_pkg_busy; then
      nz_note "Another package job is running, so the package lists weren't refreshed."
    elif ! apt-get update -qq >/dev/null 2>&1; then
      nz_note "The package lists couldn't be refreshed, so the check used the ones the server had."
    fi
  fi
  sim=$(apt-get -s -o Debug::NoLocking=1 dist-upgrade 2>&1) || {
    printf '%s\n' "$sim" | awk 'NF { last = $0 } END { print last }' >&2
    return 1
  }
  # "Inst NAME [OLD] (NEW ORIGINS [ARCH])": from a security pocket when its origins say so. What
  # Nearzero never updates (Docker) waits for the person, so it is among the others.
  list=$(printf '%s\n' "$sim" | awk -v keep="$NZ_APT_KEEP" '
    BEGIN { kept = split(keep, names, " ") }
    /^Inst / {
      kind = index(tolower(substr($0, length($1) + length($2) + 3)), "security") ? "security" : "other"
      for (i = 1; i <= kept; i++) if (index($2, names[i]) == 1) kind = "kept"
      print kind, $2, ($3 ~ /^\[/ ? substr($3, 2, length($3) - 2) : "")
    }')
  hidden=$(nz_apt_hidden "$(printf '%s\n' "$list" | awk '$1 == "other" && NF == 3 { print $2, $3 }')") ||
    hidden=""
  printf '%s\n' "$list" | awk -v hidden="$hidden" '
    BEGIN { n = split(hidden, names, "\n"); for (i = 1; i <= n; i++) fix[names[i]] = 1 }
    NF && ($1 == "security" || ($1 == "other" && $2 in fix)) {
      s++
      if (s <= 50) print "::nz::securitypkg " $2
      next
    }
    NF { o++ }
    END { print "::nz::security " s + 0; print "::nz::other " o + 0 }'
  if [ -e /var/run/reboot-required ]; then
    nz_out "restart yes"
    if [ -r /var/run/reboot-required.pkgs ]; then
      sort -u /var/run/reboot-required.pkgs | awk 'NF && ++n <= 20 { print "::nz::restartpkg " $0 }'
    fi
  else
    nz_restart_from_kernel
  fi
  for log in /var/log/unattended-upgrades/unattended-upgrades.log /var/log/unattended-upgrades/unattended-upgrades.log.1; do
    [ -r "$log" ] || continue
    # A run that installed everything logs "All upgrades installed"; one that installed only
    # some lists them as "Packages that were upgraded:".
    line=$(awk '/All upgrades installed|Packages that were upgraded:/ { last = $0 } END { print last }' "$log")
    [ -n "$line" ] || continue
    # The log is in the server's own time.
    when=$(date -d "${line:0:19}" +%s 2>/dev/null) &&
      when=$(date -u -d "@$when" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null) || when=""
    [ -z "$when" ] || nz_out "lastinstalled $when"
    break
  done
}

# ---- Fedora and the Red Hat family: a daily timer of Nearzero's running dnf

nz_dnf=dnf
# Amazon Linux keeps a server on the release it was made from, whose repositories never change:
# fixes come in later releases only, and dnf looks at those when told to.
nz_dnf_release=""
nz_dnf_write() {
  local tmp
  install -d -m 0755 /usr/local/lib/nearzero /var/lib/nearzero
  tmp=$(mktemp "$NZ_DNF_SCRIPT.XXXXXX")
  sed -e "s|@KEEP@|$NZ_DNF_KEEP|" -e "s|@RELEASE@|$nz_dnf_release|" >"$tmp" <<'NZ_EOF'
#!/bin/bash
# Written by Nearzero (spec 46): installs the updates this system marks as security fixes, leaving
# Docker alone and never restarting the server, so apps keep running. Run every day by
# nearzero-security-updates.timer, and by Update now in Nearzero.
set -uo pipefail
export LC_ALL=C LANG=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
dnf=dnf
command -v dnf >/dev/null 2>&1 || dnf=dnf5
args=(-y @RELEASE@ upgrade --security)
for item in @KEEP@; do args+=("--exclude=$item"); done
before=$(rpm -qa --qf '%{NAME} %{EVR}.%{ARCH}\n' | sort)
"$dnf" "${args[@]}"
rc=$?
after=$(rpm -qa --qf '%{NAME} %{EVR}.%{ARCH}\n' | sort)
installed=$(comm -13 <(printf '%s\n' "$before") <(printf '%s\n' "$after") | awk 'END { print NR }')
if [ "$installed" -gt 0 ]; then
  mkdir -p /var/lib/nearzero
  date -u +%Y-%m-%dT%H:%M:%SZ >/var/lib/nearzero/security-updates.last
fi
exit "$rc"
NZ_EOF
  chmod 0755 "$tmp"
  mv -f "$tmp" "$NZ_DNF_SCRIPT"
  cat >"$NZ_DNF_UNIT.service" <<'NZ_EOF'
[Unit]
Description=Nearzero: install security updates
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/lib/nearzero/security-updates
Nice=10
TimeoutStartSec=1h
NZ_EOF
  cat >"$NZ_DNF_UNIT.timer" <<'NZ_EOF'
[Unit]
Description=Nearzero: install security updates every day

[Timer]
OnCalendar=*-*-* 06:00:00
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
NZ_EOF
}

nz_dnf_enable() {
  nz_doing "Turning on daily security updates"
  nz_dnf_write
  systemctl daemon-reload
  systemctl enable --now nearzero-security-updates.timer >/dev/null 2>&1
  nz_out "changed on"
}

nz_dnf_disable() {
  nz_doing "Turning off daily security updates"
  if nz_systemd && [ -f "$NZ_DNF_UNIT.timer" ]; then
    systemctl disable --now nearzero-security-updates.timer >/dev/null 2>&1
  fi
  nz_out "changed off"
}

nz_dnf_update() {
  local before after rc=0
  [ -x "$NZ_DNF_SCRIPT" ] || nz_dnf_write
  nz_wait_pkg
  before=$(rpm -qa --qf '%{NAME} %{EVR}.%{ARCH}\n' | sort)
  nz_doing "Installing the security updates"
  "$NZ_DNF_SCRIPT" || rc=$?
  after=$(rpm -qa --qf '%{NAME} %{EVR}.%{ARCH}\n' | sort)
  nz_out "installed $(comm -13 <(printf '%s\n' "$before") <(printf '%s\n' "$after") | awk 'END { print NR }')"
  if [ "$rc" -ne 0 ]; then
    echo "dnf stopped with exit code $rc." >&2
    return "$rc"
  fi
}

# dnf's list: "NAME.ARCH EVR REPO", the name alone on a line of its own when it's long.
NZ_DNF_LIST='
  function add(p) { n++; sub(/\.[^.]*$/, "", p); if (pkgs && n <= 50) print "::nz::securitypkg " p }
  /^Obsoleting/ { exit }
  NF == 3 && $1 ~ /\./ { add($1); held = ""; next }
  NF == 1 && $1 ~ /\./ { held = $1; next }
  NF == 2 && held != "" { add(held); held = ""; next }
  END { print n + 0 }'

nz_dnf_check() {
  local list all rc=0 security total args=() item restarting nrc
  if nz_systemd && systemctl is-enabled --quiet nearzero-security-updates.timer 2>/dev/null; then
    nz_out "automatic on"
  else
    nz_out "automatic off"
  fi
  for item in $NZ_DNF_KEEP; do args+=("--exclude=$item"); done
  # shellcheck disable=SC2086
  list=$("$nz_dnf" -q $nz_dnf_release check-update --security "${args[@]}" 2>&1) || rc=$?
  if [ "$rc" -ne 0 ] && [ "$rc" -ne 100 ]; then
    printf '%s\n' "$list" | awk 'NF { last = $0 } END { print last }' >&2
    return 1
  fi
  security=$(printf '%s\n' "$list" | awk -v pkgs=1 "$NZ_DNF_LIST" | awk '/^::nz::/ { print; next } { count = $0 } END { print "::nz::security " count + 0 }')
  printf '%s\n' "$security"
  rc=0
  # shellcheck disable=SC2086
  all=$("$nz_dnf" -q $nz_dnf_release check-update 2>&1) || rc=$?
  if [ "$rc" -ne 0 ] && [ "$rc" -ne 100 ]; then
    printf '%s\n' "$all" | awk 'NF { last = $0 } END { print last }' >&2
    return 1
  fi
  total=$(printf '%s\n' "$all" | awk -v pkgs=0 "$NZ_DNF_LIST")
  security=$(printf '%s\n' "$security" | awk '$1 == "::nz::security" { print $2 }')
  nz_out "other $((total > security ? total - security : 0))"
  if nz_has needs-restarting; then
    restarting=$(needs-restarting -r 2>/dev/null) && nrc=0 || nrc=$?
    if [ "$nrc" -eq 1 ]; then
      nz_out "restart yes"
      printf '%s\n' "$restarting" | awk '/^ *\* / { sub(/^ *\* /, ""); if (++n <= 20) print "::nz::restartpkg " $0 }'
    elif [ "$nrc" -eq 0 ]; then
      nz_out "restart no"
    else
      nz_restart_from_kernel
    fi
  else
    nz_restart_from_kernel
  fi
  if [ -r "$NZ_LAST" ]; then nz_out "lastinstalled $(awk 'NR == 1' "$NZ_LAST")"; fi
}

# ---- Which system, then the mode, then the check

nz_family=other
if nz_has apt-get && nz_has dpkg-query && [ -d /etc/apt/apt.conf.d ]; then
  nz_family=apt
elif nz_has dnf; then
  nz_family=dnf
elif nz_has dnf5; then
  nz_family=dnf
  nz_dnf=dnf5
fi
nz_system=$( (. /etc/os-release && printf '%s' "${PRETTY_NAME:-${NAME:-}}") 2>/dev/null || true)
nz_id=$( (. /etc/os-release && printf '%s' "${ID:-}") 2>/dev/null || true)
[ "$nz_id" != amzn ] || nz_dnf_release="--releasever=latest"
nz_out "family $nz_family"
nz_out "system $nz_system"
if [ "$nz_family" = other ]; then
  nz_out "unsupported system"
  nz_out "done"
  exit 0
fi
# CentOS Stream publishes no security advisories, so there is nothing to tell security fixes by.
if [ "$nz_id" = centos ]; then
  nz_out "unsupported centos"
  nz_out "done"
  exit 0
fi
# The daily run on the Red Hat family is a systemd timer.
if [ "$nz_family" = dnf ] && ! nz_systemd; then
  nz_out "unsupported nosystemd"
  nz_out "done"
  exit 0
fi
case "$nz_mode" in
  enable) "nz_${nz_family}_enable" ;;
  disable) "nz_${nz_family}_disable" ;;
  update) "nz_${nz_family}_update" ;;
  check) ;;
  *)
    echo "Unknown mode: $nz_mode" >&2
    exit 2
    ;;
esac
"nz_${nz_family}_check"
nz_out "done"
