import { lexShell, type Segment } from "./shell-words.ts";

/**
 * What a command the Agent wants to run on a server does (spec 34.2), decided here from the
 * command itself, never from what the model says about it:
 *
 * - read: every part only looks (a known way of reading files, the system, services, Docker or
 *   the network), with no writing redirection, substitution, subshell, background job or secret
 *   file. It runs at once.
 * - change: anything else. The person confirms the exact command first.
 * - dangerous: a change that can lose data or access (recursive removal, formatting a disk, a
 *   reboot, flushing the firewall, removing Docker volumes, piping a download into a shell…). The
 *   confirmation carries a warning.
 * - refused: would erase the root file system, is a fork bomb, or would cut Nearzero off the
 *   server (its runner, its files, the SSH user's authorized_keys). Never runs.
 */

export type CommandKind = "read" | "change" | "dangerous" | "refused";

export interface Classification {
  kind: CommandKind;
  /** Why it is dangerous or refused, in the person's words; null otherwise. */
  reason: string | null;
}

// ---- Paths and names

/** Files whose contents are secrets: reading one is always confirmed. */
const SECRET_PATHS: readonly RegExp[] = [
  /(^|\/)\.env(\.[\w.-]+)?$/i,
  /(^|\/)[\w.-]+\.env$/i,
  /(^|\/)\.(pgpass|netrc|npmrc|pypirc|git-credentials|htpasswd|my\.cnf|vault-token|s3cfg|boto)$/i,
  /(^|\/)\.[\w-]*_history$/i,
  /(^|\/)acme\.json$/i,
  /\.tfstate(\.backup)?$/i,
  /(^|\/)rclone\.conf$/i,
  /^\/etc\/mysql\/debian\.cnf$/i,
  /^\/etc\/wireguard\//i,
  /(^|\/)ssl\/private\//i,
  /(^|\/)\.cloudflared\//i,
  /(^|\/)\.config\/gcloud\//i,
  /(^|\/)[\w.-]*private[_-]?key[\w.-]*$/i,
  /(^|\/)wp-config\.php$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i,
  /(^|\/)[\w.-]*(key|priv)[\w.-]*\.pem$/i,
  /\.(key|p12|pfx|jks|keystore)$/i,
  /^\/etc\/g?shadow-?$/i,
  /(^|\/)[\w-]*(credentials|client_secret|secrets?)(\.[\w.-]+)?$/i,
  /(^|\/)\.docker\/config\.json$/i,
  /(^|\/)\.aws\//i,
  /(^|\/)\.kube\/config$|kubeconfig/i,
  /^\/proc\/.*\/environ$/i,
  /^\/etc\/nearzero\/(runner|credentials|token)/i,
  /(^|\/)\.ssh\/(?!.*\.pub$)(?!known_hosts$)(?!authorized_keys$)(?!config$)[^/]+$/i,
];

/** Commands that only show a file's name, size or type, never its contents. */
const META_ONLY = new Set([
  "ls",
  "dir",
  "stat",
  "file",
  "du",
  "find",
  "tree",
  "namei",
  "lsattr",
  "getfacl",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "test",
  "[",
  "wc",
  "sha256sum",
  "sha1sum",
  "sha512sum",
  "md5sum",
  "b2sum",
  "cksum",
]);

/** Nearzero's own runner and files: changing them cuts Nearzero off the server. */
const NEARZERO_PARTS =
  /nearzero-runner|\/etc\/nearzero\b|\/opt\/nearzero\b|\/var\/lib\/nearzero\b/i;
const AUTHORIZED_KEYS = /authorized_keys/i;

/** System folders a recursive owner or mode change ruins. */
const SYSTEM_DIR =
  /^\/(\*|bin|boot|dev|etc|home|lib|lib32|lib64|opt|proc|root|run|sbin|srv|sys|usr|var)?\/?\*?$/;
/** Files whose loss or a bad edit locks people out or stops the machine booting. */
const CRITICAL_FILES =
  /\/etc\/(ssh\/|sudoers|fstab|passwd|shadow|group|gshadow|hosts\b|resolv\.conf|netplan\/|network\/interfaces|default\/grub)|\/boot\//i;

/** Services whose stop or restart cuts access or stops every app at once. */
const CRITICAL_SERVICES =
  /^(ssh|sshd|openssh-server|docker|docker\.socket|containerd|networking|systemd-networkd|systemd-resolved|NetworkManager|firewalld|ufw|nearzero-runner)(\.service)?$/;

// ---- Read-only commands

/** Wrappers that run the rest of the words as the command. */
const PASS_THROUGH = new Set([
  "sudo",
  "env",
  "nice",
  "ionice",
  "time",
  "stdbuf",
  "command",
  "builtin",
  "timeout",
]);

/** Commands that can only look, at least with the right arguments (READ_WHEN decides those). */
const READ_COMMANDS = new Set([
  "cat",
  "tac",
  "head",
  "tail",
  "nl",
  "wc",
  "cut",
  "tr",
  "column",
  "fold",
  "fmt",
  "rev",
  "paste",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "zgrep",
  "zcat",
  "bzcat",
  "xzcat",
  "zless",
  "less",
  "more",
  "strings",
  "file",
  "stat",
  "ls",
  "dir",
  "tree",
  "du",
  "df",
  "locate",
  "which",
  "whereis",
  "type",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "pwd",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "date",
  "cal",
  "uptime",
  "w",
  "who",
  "whoami",
  "id",
  "groups",
  "last",
  "lastlog",
  "lastb",
  "uname",
  "arch",
  "nproc",
  "lscpu",
  "lsblk",
  "lsmem",
  "lspci",
  "lsusb",
  "lsmod",
  "lsof",
  "lsattr",
  "getfacl",
  "namei",
  "blkid",
  "findmnt",
  "free",
  "vmstat",
  "iostat",
  "mpstat",
  "sar",
  "ps",
  "pgrep",
  "pidof",
  "pstree",
  "ss",
  "netstat",
  "dig",
  "nslookup",
  "host",
  "drill",
  "whois",
  "traceroute",
  "traceroute6",
  "tracepath",
  "getent",
  "jq",
  "yq",
  "diff",
  "cmp",
  "comm",
  "sha256sum",
  "sha1sum",
  "sha512sum",
  "md5sum",
  "cksum",
  "b2sum",
  "base64",
  "xxd",
  "hexdump",
  "od",
  "sleep",
  "cd",
  "export",
  "set",
  "unset",
  "systemd-analyze",
  "sestatus",
  "getenforce",
  "aa-status",
  "swapon",
  "env",
  "printenv",
  "ulimit",
  "nginx",
  "apachectl",
  "apache2ctl",
  "httpd",
  "node",
  "python",
  "python3",
  "java",
  "go",
  "php",
  "ruby",
  "openssl",
  "ssh-keygen",
  "ssh",
  "certbot",
  "fail2ban-client",
  "ethtool",
  "lsns",
  "loginctl",
  "atq",
  "sort",
  "uniq",
  "awk",
  "gawk",
  "mawk",
  "sed",
  "find",
  "top",
  "ping",
  "ping6",
  "mtr",
  "curl",
  "wget",
  "nc",
  "ncat",
  "ip",
  "ifconfig",
  "route",
  "arp",
  "iptables",
  "ip6tables",
  "iptables-save",
  "ip6tables-save",
  "nft",
  "ufw",
  "firewall-cmd",
  "systemctl",
  "service",
  "journalctl",
  "dmesg",
  "docker",
  "podman",
  "kubectl",
  "crictl",
  "git",
  "apt",
  "apt-cache",
  "dpkg",
  "dpkg-query",
  "rpm",
  "dnf",
  "yum",
  "apk",
  "snap",
  "pip",
  "pip3",
  "npm",
  "crontab",
  "hostname",
  "hostnamectl",
  "timedatectl",
  "localectl",
  "sysctl",
  "mount",
  "fuser",
  "smartctl",
  "caddy",
  "traefik",
  "ldd",
]);

const has = (args: string[], ...names: string[]) =>
  args.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)));
/** A short flag letter inside any bundle of short flags (-rf, -fr, -bn1…). */
const hasShort = (args: string[], letter: string) =>
  args.some(
    (arg) => !arg.startsWith("--") && (/^-([A-Za-z]+)/.exec(arg)?.[1] ?? "").includes(letter),
  );
const positional = (args: string[]) => args.filter((arg) => !arg.startsWith("-"));
const firstSub = (args: string[]) => positional(args)[0] ?? "";

/** Read-only checks for commands whose arguments decide whether they only look. */
const READ_WHEN: Record<string, (args: string[]) => boolean> = {
  less: (args) =>
    !hasShort(args, "o") && !hasShort(args, "O") && !has(args, "--log-file", "--LOG-FILE"),
  find: (args) =>
    !has(
      args,
      "-delete",
      "-exec",
      "-execdir",
      "-ok",
      "-okdir",
      "-fprint",
      "-fprint0",
      "-fprintf",
      "-fls",
    ),
  sort: (args) => !hasShort(args, "o") && !has(args, "--output"),
  uniq: (args) => positional(args).length <= 1,
  // Every word is checked: with -F , the program isn't the first one. Program files, in-place
  // editing and extensions can do anything.
  awk: (args) =>
    !hasShort(args, "f") &&
    !hasShort(args, "i") &&
    !hasShort(args, "l") &&
    !hasShort(args, "E") &&
    !has(args, "--file", "--include", "--load", "--exec") &&
    !args.some((arg) => /system|[>|]|getline|@load|@include|inplace/.test(arg)),
  gawk: (args) => READ_WHEN.awk?.(args) ?? false,
  mawk: (args) => READ_WHEN.awk?.(args) ?? false,
  // Only printing lines by number or pattern: sed -n '10,20p', sed -n '/error/p'.
  sed: (args) =>
    hasShort(args, "n") &&
    !hasShort(args, "i") &&
    !hasShort(args, "e") &&
    !hasShort(args, "f") &&
    !has(args, "--in-place", "--expression", "--file") &&
    /^((\d+|\$|\/[^/]*\/)(,(\d+|\$|\/[^/]*\/))?)?p$/.test(positional(args)[0] ?? ""),
  top: (args) => hasShort(args, "b"),
  ping: (args) => hasShort(args, "c") || has(args, "-c"),
  ping6: (args) => READ_WHEN.ping?.(args) ?? false,
  mtr: (args) => hasShort(args, "r") || has(args, "--report"),
  nc: (args) =>
    hasShort(args, "z") &&
    !hasShort(args, "e") &&
    !hasShort(args, "c") &&
    !hasShort(args, "l") &&
    !has(args, "--exec", "--sh-exec", "--lua-exec", "--listen"),
  ncat: (args) => READ_WHEN.nc?.(args) ?? false,
  curl: (args) =>
    !hasShort(args, "O") &&
    !hasShort(args, "T") &&
    !hasShort(args, "d") &&
    !hasShort(args, "F") &&
    !hasShort(args, "K") &&
    !hasShort(args, "c") &&
    !has(
      args,
      "--remote-name",
      "--remote-name-all",
      "--upload-file",
      "--data",
      "--data-raw",
      "--data-binary",
      "--data-urlencode",
      "--data-ascii",
      "--form",
      "--form-string",
      "--json",
      "--config",
      "--cookie-jar",
      "--output-dir",
      "--create-dirs",
      "--trace",
      "--trace-ascii",
      "--libcurl",
      "--etag-save",
      "--hsts",
      "--alt-svc",
    ) &&
    curlOutputIsNull(args) &&
    curlFlagValue(args, "-D", "--dump-header").every((file) => ["-", "/dev/null"].includes(file)) &&
    curlFlagValue(args, "", "--stderr").every((file) => ["-", "/dev/null"].includes(file)) &&
    !args.some((arg) => arg.includes("%output{")) &&
    curlMethodReads(args),
  wget: (args) =>
    !hasShort(args, "o") &&
    !hasShort(args, "a") &&
    !hasShort(args, "e") &&
    !hasShort(args, "r") &&
    !hasShort(args, "m") &&
    !hasShort(args, "p") &&
    !has(
      args,
      "--output-file",
      "--append-output",
      "--execute",
      "--config",
      "--post-data",
      "--post-file",
      "--body-data",
      "--body-file",
      "--method",
      "--save-cookies",
      "--recursive",
      "--mirror",
      "--page-requisites",
    ) &&
    (has(args, "--spider") ||
      args.some(
        (arg, i) =>
          (arg === "-O" || arg === "-qO" || arg === "--output-document") && args[i + 1] === "-",
      ) ||
      args.some((arg) => arg === "-O-" || arg === "-qO-" || arg === "--output-document=-")),
  ip: (args) => {
    const words = positional(args);
    if (words.length === 0) return false;
    const objects = [
      "addr",
      "address",
      "a",
      "route",
      "r",
      "ro",
      "link",
      "l",
      "neigh",
      "n",
      "rule",
      "maddress",
      "netns",
      "tunnel",
      "-s",
    ];
    if (!objects.includes(words[0] as string)) return false;
    return words.length === 1 || ["show", "list", "ls", "get"].includes(words[1] as string);
  },
  ifconfig: (args) => positional(args).length <= 1,
  route: (args) => positional(args).length === 0,
  arp: (args) => positional(args).length === 0,
  iptables: (args) => iptablesReads(args),
  ip6tables: (args) => iptablesReads(args),
  nft: (args) => ["list", "-a"].includes(positional(args)[0] ?? "") || has(args, "--version"),
  ufw: (args) => ["status", "version", "app"].includes(firstSub(args)) && !args.includes("update"),
  "firewall-cmd": (args) =>
    args.length > 0 &&
    args.every((arg) => /^--(list-|get-|query-|state|version|info-|zone=|permanent)/.test(arg)) &&
    args.some((arg) => /^--(list-|get-|query-|state|version|info-)/.test(arg)),
  systemctl: (args) => {
    const sub = firstSub(args);
    if (sub === "" && args.length > 0) return args.every((arg) => arg.startsWith("-"));
    return [
      "status",
      "is-active",
      "is-enabled",
      "is-failed",
      "is-system-running",
      "list-units",
      "list-unit-files",
      "list-timers",
      "list-sockets",
      "list-dependencies",
      "list-jobs",
      "show",
      "cat",
      "get-default",
    ].includes(sub);
  },
  service: (args) => ["status", "--status-all"].includes(args[1] ?? args[0] ?? ""),
  journalctl: (args) =>
    !has(
      args,
      "--vacuum-size",
      "--vacuum-time",
      "--vacuum-files",
      "--rotate",
      "--flush",
      "--sync",
      "--setup-keys",
      "--relinquish-var",
      "--smart-relinquish-var",
    ),
  dmesg: (args) =>
    !hasShort(args, "c") &&
    !hasShort(args, "C") &&
    !hasShort(args, "D") &&
    !hasShort(args, "E") &&
    !hasShort(args, "n") &&
    !has(args, "--clear", "--read-clear", "--console-off", "--console-on", "--console-level"),
  docker: (args) => dockerReads(args),
  podman: (args) => dockerReads(args),
  kubectl: (args) =>
    [
      "get",
      "describe",
      "logs",
      "top",
      "version",
      "cluster-info",
      "explain",
      "api-resources",
      "api-versions",
      "events",
    ].includes(firstSub(args)) && !args.some((arg) => /^secrets?$|^secret\//.test(arg)),
  crictl: (args) =>
    [
      "ps",
      "pods",
      "images",
      "logs",
      "inspect",
      "inspectp",
      "inspecti",
      "stats",
      "info",
      "version",
    ].includes(firstSub(args)),
  git: (all) => {
    const args = gitAfterGlobalOptions(all);
    if (args === null) return false;
    // Writing a file, or running a pager or a program named in the command.
    if (has(args, "--output", "--open-files-in-pager", "--upload-pack", "--receive-pack", "--exec"))
      return false;
    const sub = firstSub(args);
    if (sub === "grep" && hasShort(args, "O")) return false;
    if (sub === "ls-remote" && hasShort(args, "u")) return false;
    if (
      [
        "status",
        "log",
        "diff",
        "show",
        "rev-parse",
        "ls-files",
        "blame",
        "describe",
        "shortlog",
        "reflog",
        "ls-remote",
        "grep",
        "cat-file",
        "whatchanged",
        "--version",
        "version",
      ].includes(sub)
    )
      return true;
    if (sub === "branch")
      return (
        !hasShort(args, "d") &&
        !hasShort(args, "D") &&
        !hasShort(args, "m") &&
        !hasShort(args, "M") &&
        !hasShort(args, "c") &&
        !hasShort(args, "C") &&
        !has(
          args,
          "--delete",
          "--move",
          "--copy",
          "--set-upstream-to",
          "--unset-upstream",
          "--edit-description",
        ) &&
        positional(args).length <= 1
      );
    if (sub === "remote")
      return (
        positional(args).length === 1 || ["show", "get-url"].includes(positional(args)[1] ?? "")
      );
    if (sub === "tag")
      return positional(args).length === 1 || hasShort(args, "l") || has(args, "--list");
    if (sub === "stash") return ["list", "show"].includes(positional(args)[1] ?? "");
    if (sub === "config") return has(args, "--get", "--get-all", "--list") || hasShort(args, "l");
    return false;
  },
  apt: (args) =>
    ["list", "show", "policy", "search", "depends", "rdepends", "changelog"].includes(
      firstSub(args),
    ),
  "apt-cache": (args) =>
    [
      "show",
      "policy",
      "search",
      "depends",
      "rdepends",
      "madison",
      "showpkg",
      "stats",
      "pkgnames",
    ].includes(firstSub(args)),
  dpkg: (args) =>
    args.length > 0 &&
    args.every(
      (arg) =>
        /^(-l|-L|-s|-S|-p|--list|--listfiles|--status|--search|--print-avail|--get-selections|--print-architecture|--version|-V|--verify)$/.test(
          arg,
        ) || !arg.startsWith("-"),
    ) &&
    args.some((arg) => arg.startsWith("-")),
  "dpkg-query": () => true,
  rpm: (args) =>
    args.some((arg) => /^-q|^--query|^-V|^--verify/.test(arg)) &&
    !args.some((arg) =>
      /^-(e|i|U|F)|^--(erase|install|upgrade|freshen|import|rebuilddb)/.test(arg),
    ),
  dnf: (args) =>
    [
      "list",
      "info",
      "search",
      "repolist",
      "repoquery",
      "provides",
      "check-update",
      "--version",
      "version",
    ].includes(firstSub(args)) ||
    (firstSub(args) === "history" && ["list", "info", ""].includes(positional(args)[1] ?? "")),
  yum: (args) => READ_WHEN.dnf?.(args) ?? false,
  apk: (args) =>
    ["info", "list", "search", "policy", "version", "stats", "dot"].includes(firstSub(args)) &&
    !has(args, "--update-cache", "-U"),
  snap: (args) =>
    ["list", "info", "services", "logs", "version", "changes", "connections", "find"].includes(
      firstSub(args),
    ),
  pip: (args) =>
    ["list", "show", "freeze", "check", "--version", "-V"].includes(
      firstSub(args) || args[0] || "",
    ),
  pip3: (args) => READ_WHEN.pip?.(args) ?? false,
  npm: (args) =>
    [
      "ls",
      "list",
      "view",
      "info",
      "outdated",
      "doctor",
      "config",
      "root",
      "prefix",
      "-v",
      "--version",
    ].includes(args[0] ?? "") &&
    !(args[0] === "config" && !["get", "list", "ls"].includes(args[1] ?? "")),
  crontab: (args) =>
    args.length > 0 &&
    args.every((arg) => arg === "-l" || arg === "-u" || !arg.startsWith("-")) &&
    args.includes("-l"),
  hostname: (args) => positional(args).length === 0,
  hostnamectl: (args) => ["", "status"].includes(firstSub(args)),
  timedatectl: (args) =>
    ["", "status", "show", "list-timezones", "timesync-status", "show-timesync"].includes(
      firstSub(args),
    ),
  localectl: (args) => ["", "status", "list-locales", "list-keymaps"].includes(firstSub(args)),
  sysctl: (args) =>
    !hasShort(args, "w") &&
    !hasShort(args, "p") &&
    !has(args, "--write", "--load", "--system") &&
    !positional(args).some((arg) => arg.includes("=")),
  mount: (args) =>
    args.length === 0 || (args.length === 1 && ["-l", "--show-labels"].includes(args[0] as string)),
  fuser: (args) => !hasShort(args, "k") && !has(args, "--kill"),
  swapon: (args) =>
    args.length > 0 &&
    args.every((arg) => ["--show", "-s", "--summary", "--noheadings", "--bytes"].includes(arg)),
  nginx: (args) =>
    args.length > 0 && args.every((arg) => ["-t", "-T", "-v", "-V", "-q"].includes(arg)),
  apachectl: (args) => ["-t", "-S", "-M", "-v", "-V", "configtest", "-D"].includes(args[0] ?? ""),
  apache2ctl: (args) => READ_WHEN.apachectl?.(args) ?? false,
  httpd: (args) =>
    args.length > 0 && args.every((arg) => ["-t", "-S", "-M", "-v", "-V"].includes(arg)),
  node: (args) => args.length === 1 && ["-v", "--version"].includes(args[0] as string),
  python: (args) => args.length === 1 && ["-V", "--version"].includes(args[0] as string),
  python3: (args) => READ_WHEN.python?.(args) ?? false,
  java: (args) => args.length === 1 && ["-version", "--version"].includes(args[0] as string),
  go: (args) => args.length === 1 && args[0] === "version",
  php: (args) => args.length === 1 && ["-v", "-m", "-i", "--version"].includes(args[0] as string),
  ruby: (args) => args.length === 1 && ["-v", "--version"].includes(args[0] as string),
  openssl: (args) =>
    ["s_client", "x509", "version", "verify", "ciphers", "crl", "req"].includes(args[0] ?? "") &&
    !has(
      args,
      "-out",
      "-new",
      "-newkey",
      "-signkey",
      "-keyout",
      "-sess_out",
      "-keylogfile",
      "-msgfile",
      "-writerand",
    ) &&
    (args[0] !== "req" || has(args, "-noout")),
  "ssh-keygen": (args) => hasShort(args, "l") || hasShort(args, "F") || hasShort(args, "y"),
  ssh: (args) => args.length === 1 && args[0] === "-V",
  certbot: (args) => ["certificates", "--version", "plugins"].includes(args[0] ?? ""),
  "fail2ban-client": (args) =>
    ["status", "ping", "version", "get", "banned"].includes(args[0] ?? ""),
  ethtool: (args) =>
    !hasShort(args, "s") &&
    !hasShort(args, "K") &&
    !hasShort(args, "G") &&
    !hasShort(args, "A") &&
    !hasShort(args, "C"),
  loginctl: (args) =>
    [
      "",
      "list-sessions",
      "list-users",
      "list-seats",
      "show-session",
      "show-user",
      "session-status",
      "user-status",
    ].includes(firstSub(args)),
  caddy: (args) =>
    ["version", "validate", "list-modules", "fmt", "environ", "build-info"].includes(
      args[0] ?? "",
    ) && !has(args, "--overwrite"),
  traefik: (args) => ["version", "healthcheck"].includes(args[0] ?? ""),
  watch: () => false,
  smartctl: (args) =>
    args.every(
      (arg) =>
        /^-(a|H|i|x|A|c|l)$|^--(all|health|info|xall|attributes|capabilities|log)/.test(arg) ||
        !arg.startsWith("-"),
    ),
};

/** The values given to a flag: `-D file`, `--dump-header file`, `--dump-header=file`, `-Dfile`. */
function curlFlagValue(args: string[], short: string, long: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === long || (short !== "" && arg === short)) values.push(args[i + 1] ?? "");
    else if (arg.startsWith(`${long}=`)) values.push(arg.slice(long.length + 1));
    else if (short !== "" && /^-[A-Za-z]/.test(arg) && !arg.startsWith("--")) {
      // In a bundle the flag takes the rest (-Dfile), or the next word when it ends it (-sD file).
      const at = arg.indexOf(short.slice(1));
      if (at === -1) continue;
      values.push(at === arg.length - 1 ? (args[i + 1] ?? "") : arg.slice(at + 1));
    }
  }
  return values;
}

/**
 * Git's own options before the subcommand: -C and the directories are fine to look through;
 * -c, --config-env and --exec-path can run programs, so a command with them isn't a read.
 */
function gitAfterGlobalOptions(args: string[]): string[] | null {
  let rest = args;
  while (rest.length > 0) {
    const arg = rest[0] as string;
    if (arg === "-C") rest = rest.slice(2);
    else if (
      /^--(git-dir|work-tree|namespace)=/.test(arg) ||
      [
        "--no-pager",
        "-P",
        "--no-replace-objects",
        "--literal-pathspecs",
        "--no-optional-locks",
      ].includes(arg)
    )
      rest = rest.slice(1);
    else if (
      arg === "-c" ||
      arg.startsWith("-c") ||
      /^--(config-env|exec-path)/.test(arg) ||
      arg === "-p" ||
      arg === "--paginate"
    )
      return null;
    else break;
  }
  return rest;
}

function curlOutputIsNull(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "-o" || arg === "--output") {
      if (!["/dev/null", "-"].includes(args[i + 1] ?? "")) return false;
    } else if (arg.startsWith("--output=")) {
      if (!["--output=/dev/null", "--output=-"].includes(arg)) return false;
    } else if (/^-[A-Za-z]*o/.test(arg) && !arg.startsWith("--")) {
      // -so /dev/null, -sSo file: the o takes the next word.
      if (arg.endsWith("o") && ["/dev/null", "-"].includes(args[i + 1] ?? "")) continue;
      return false;
    }
  }
  return true;
}

function curlMethodReads(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    let method: string | null = null;
    if (arg === "-X" || arg === "--request") method = args[i + 1] ?? "";
    else if (arg.startsWith("--request=")) method = arg.slice("--request=".length);
    else if (/^-X./.test(arg)) method = arg.slice(2);
    if (method !== null && !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) return false;
  }
  return true;
}

function iptablesReads(args: string[]): boolean {
  if (args.length === 0) return false;
  let listed = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (["-t", "--table"].includes(arg)) {
      i++;
      continue;
    }
    if (
      /^-[LSnvx]+$/.test(arg) ||
      ["--list", "--list-rules", "--line-numbers", "--numeric", "--verbose", "--exact"].includes(
        arg,
      )
    ) {
      if (/[LS]/.test(arg) || arg.startsWith("--list")) listed = true;
      continue;
    }
    if (!arg.startsWith("-")) continue; // a chain name after -L
    return false;
  }
  return listed;
}

const DOCKER_OPTIONS_WITH_VALUE = new Set([
  "-H",
  "--host",
  "--context",
  "-c",
  "--config",
  "--log-level",
  "-l",
]);

function dockerReads(args: string[]): boolean {
  // Global options before the subcommand.
  let rest = args;
  while (rest.length > 0 && (rest[0] as string).startsWith("-")) {
    rest = DOCKER_OPTIONS_WITH_VALUE.has(rest[0] as string) ? rest.slice(2) : rest.slice(1);
  }
  const [sub = "", ...more] = rest;
  const second = positional(more)[0] ?? "";
  switch (sub) {
    case "ps":
    case "logs":
    case "inspect":
    case "images":
    case "version":
    case "info":
    case "top":
    case "port":
    case "diff":
    case "history":
    case "search":
    case "--version":
    case "-v":
      return true;
    case "stats":
      return has(more, "--no-stream");
    case "events":
      return has(more, "--until");
    case "image":
      return ["ls", "list", "inspect", "history"].includes(second);
    case "container":
      return (
        ["ls", "list", "inspect", "logs", "top", "port", "diff", "stats"].includes(second) &&
        (second !== "stats" || has(more, "--no-stream"))
      );
    case "network":
    case "volume":
    case "context":
    case "plugin":
    case "secret":
    case "config":
    case "node":
    case "service":
      return ["ls", "list", "inspect"].includes(second) || (sub === "service" && second === "logs");
    case "system":
      return (
        ["df", "info", "events"].includes(second) && (second !== "events" || has(more, "--until"))
      );
    case "buildx":
      return ["ls", "du", "inspect", "version"].includes(second);
    case "manifest":
      return second === "inspect";
    case "compose": {
      // Compose options before its own subcommand (-f file, -p name, --project-directory dir).
      let words = more;
      while (words.length > 0 && (words[0] as string).startsWith("-")) {
        words = [
          "-f",
          "--file",
          "-p",
          "--project-name",
          "--project-directory",
          "--env-file",
          "--profile",
        ].includes(words[0] as string)
          ? words.slice(2)
          : words.slice(1);
      }
      return ["ps", "logs", "config", "ls", "images", "top", "version", "port", "events"].includes(
        words[0] ?? "",
      );
    }
    default:
      return false;
  }
}

// ---- Dangerous changes

function dangerousReason(words: string[], text: string): string | null {
  const [name = "", ...args] = words;
  const base = name.split("/").at(-1) ?? name;
  if (base === "rm" && (hasShort(args, "r") || hasShort(args, "R") || has(args, "--recursive"))) {
    return "It deletes folders with everything in them, and that can't be undone.";
  }
  if (
    base === "rm" &&
    positional(args).some(
      (path) => CRITICAL_FILES.test(path) || /^\/(etc|boot|usr|bin|sbin|lib)\//.test(path),
    )
  ) {
    return "It deletes system files, and the server may stop working or booting.";
  }
  if (
    /^mkfs(\.\w+)?$/.test(base) ||
    base === "mke2fs" ||
    base === "mkswap" ||
    base === "wipefs" ||
    base === "shred"
  ) {
    return "It erases a disk or a file for good.";
  }
  if (base === "dd" && args.some((arg) => arg.startsWith("of="))) {
    return "It writes raw data over a disk or file, and that can't be undone.";
  }
  if (
    ["fdisk", "sfdisk", "gdisk", "parted", "cfdisk", "sgdisk"].includes(base) &&
    !hasShort(args, "l") &&
    !has(args, "--list", "print")
  ) {
    return "It changes a disk's partitions, which can lose its data.";
  }
  if (["pvremove", "vgremove", "lvremove", "cryptsetup", "zpool", "mdadm"].includes(base)) {
    return "It changes disks or volumes, which can lose their data.";
  }
  if (
    ["reboot", "shutdown", "halt", "poweroff"].includes(base) ||
    (base === "init" && ["0", "6"].includes(args[0] ?? ""))
  ) {
    return "It restarts or stops the server: every app on it goes down until it's back.";
  }
  if (base === "systemctl") {
    const sub = firstSub(args);
    if (
      [
        "reboot",
        "poweroff",
        "halt",
        "kexec",
        "rescue",
        "emergency",
        "isolate",
        "suspend",
        "hibernate",
      ].includes(sub)
    ) {
      return "It restarts or stops the server: every app on it goes down until it's back.";
    }
    const units = positional(args).slice(1);
    if (
      ["stop", "disable", "mask", "restart", "kill", "reload-or-restart", "try-restart"].includes(
        sub,
      ) &&
      units.some((unit) => CRITICAL_SERVICES.test(unit))
    ) {
      return "It stops or restarts a service the server's access or every app depends on (SSH, Docker or the network).";
    }
  }
  if (
    base === "service" &&
    CRITICAL_SERVICES.test(args[0] ?? "") &&
    ["stop", "restart"].includes(args[1] ?? "")
  ) {
    return "It stops or restarts a service the server's access or every app depends on (SSH, Docker or the network).";
  }
  if (
    ["userdel", "deluser", "groupdel", "delgroup", "passwd", "chpasswd"].includes(base) ||
    (base === "usermod" &&
      (hasShort(args, "L") || hasShort(args, "e") || has(args, "--lock", "--expiredate")))
  ) {
    return "It changes or removes user accounts and can lock people out.";
  }
  if (
    ["iptables", "ip6tables"].includes(base) &&
    (hasShort(args, "F") ||
      hasShort(args, "X") ||
      hasShort(args, "P") ||
      has(args, "--flush", "--delete-chain", "--policy"))
  ) {
    return "It flushes firewall rules or changes their default, which can cut off access.";
  }
  if (base === "nft" && /flush|delete/.test(args.join(" "))) {
    return "It flushes firewall rules, which can cut off access.";
  }
  if (
    base === "ufw" &&
    ["disable", "reset", "delete", "deny", "reject", "default"].includes(firstSub(args))
  ) {
    return "It changes the firewall in a way that can cut off access or open the server.";
  }
  if (
    base === "firewall-cmd" &&
    has(
      args,
      "--panic-on",
      "--remove-service",
      "--remove-port",
      "--set-default-zone",
      "--reload",
      "--complete-reload",
    )
  ) {
    return "It changes the firewall in a way that can cut off access.";
  }
  if (base === "docker" || base === "podman") {
    const joined = ` ${args.join(" ")} `;
    if (
      / (system|image|container|network|builder|buildx) prune /.test(joined) ||
      / volume (rm|remove|prune) /.test(joined)
    ) {
      return "It removes Docker data (images, containers or volumes) for good.";
    }
    if (/ compose /.test(joined) && / down /.test(joined) && /( -v | --volumes )/.test(joined)) {
      return "It removes the stack's volumes with their data.";
    }
    if (
      / (rm|container rm) /.test(joined) &&
      (hasShort(args, "f") || has(args, "--force") || hasShort(args, "v"))
    ) {
      return "It force-removes containers, and data not kept in a volume is lost.";
    }
    if (/ (stop|kill|restart) /.test(joined) && /traefik|nearzero/i.test(joined)) {
      return "It stops Nearzero's router or another of its containers: every app on the server stops answering.";
    }
  }
  if (
    (base === "chmod" || base === "chown" || base === "chgrp") &&
    (hasShort(args, "R") || has(args, "--recursive")) &&
    positional(args).some((path) => SYSTEM_DIR.test(path))
  ) {
    return "It changes owners or permissions of a whole system folder, which can break the server.";
  }
  if (
    base === "chmod" &&
    positional(args).some((arg) => /^0?777$/.test(arg)) &&
    (hasShort(args, "R") || has(args, "--recursive"))
  ) {
    return "It makes a whole folder writable by everyone.";
  }
  if (base === "crontab" && hasShort(args, "r")) {
    return "It deletes the user's whole crontab.";
  }
  if (
    ["apt", "apt-get", "yum", "dnf", "apk", "zypper", "pacman", "snap"].includes(base) &&
    ["remove", "purge", "autoremove", "erase", "del", "-R", "-Rs", "-Rns"].includes(
      firstSub(args) || (args[0] ?? ""),
    )
  ) {
    return "It removes installed software, and what depends on it may stop working.";
  }
  if (
    base === "git" &&
    ((firstSub(args) === "reset" && has(args, "--hard")) ||
      (firstSub(args) === "clean" && hasShort(args, "f")) ||
      (firstSub(args) === "push" &&
        (hasShort(args, "f") || has(args, "--force", "--force-with-lease"))) ||
      (firstSub(args) === "checkout" && args.includes(".")))
  ) {
    return "It throws away Git changes or rewrites history.";
  }
  if (
    (base === "kill" && positional(args).includes("1")) ||
    ((base === "pkill" || base === "killall") &&
      positional(args).some((arg) => /ssh|docker|containerd|systemd|init|nearzero/.test(arg)))
  ) {
    return "It kills a process the server's access or every app depends on.";
  }
  if (
    base === "find" &&
    (has(args, "-delete") ||
      args.some(
        (arg, i) =>
          ["-exec", "-execdir"].includes(arg) && /(^|\/)(rm|shred|unlink)$/.test(args[i + 1] ?? ""),
      ))
  ) {
    return "It deletes every file it finds, and that can't be undone.";
  }
  // What a file command writes: everything for mv, tee and truncate; the destination for cp,
  // ln and install; the files themselves for sed -i.
  const written =
    base === "mv" || base === "tee" || base === "truncate"
      ? positional(args)
      : ["cp", "ln", "install"].includes(base)
        ? positional(args).slice(-1)
        : base === "sed" && (hasShort(args, "i") || has(args, "--in-place"))
          ? positional(args).slice(1)
          : [];
  if (written.some((path) => CRITICAL_FILES.test(path))) {
    return "It edits a file that controls sign-in, users, disks or networking: a mistake can lock everyone out.";
  }
  if (
    /\bdrop\s+(database|table|schema|user|role)\b|\btruncate\s+table\b|\bflushall\b|\bflushdb\b|\bdropDatabase\s*\(/i.test(
      text,
    )
  ) {
    return "It deletes database data for good.";
  }
  return null;
}

// ---- Refused outright

const FORK_BOMB = /(\w+|:)\s*\(\s*\)\s*\{[^}]*\|\s*\1\s*&[^}]*\}/;

function refusedReason(segments: Segment[], text: string, read: boolean): string | null {
  if (FORK_BOMB.test(text)) return "It is a fork bomb, which would make the server unusable.";
  for (const segment of segments) {
    const words = unwrap(segment.words);
    const [name = "", ...args] = words;
    const base = name.split("/").at(-1) ?? name;
    if (
      base === "rm" &&
      (has(args, "--no-preserve-root") ||
        ((hasShort(args, "r") || hasShort(args, "R") || has(args, "--recursive")) &&
          positional(args).some((path) => /^\/+\*?$/.test(path) || /^\/+\.\.?\/?$/.test(path))))
    ) {
      return "It would erase the whole server.";
    }
  }
  if (!read && AUTHORIZED_KEYS.test(text)) {
    return "It changes the SSH user's authorized keys, which can cut Nearzero and everyone else off the server.";
  }
  if (!read && NEARZERO_PARTS.test(text)) {
    const restart = segments.every((segment) => {
      const words = unwrap(segment.words);
      return words[0] === "systemctl" && firstSub(words.slice(1)) === "restart";
    });
    if (!restart) {
      return "It stops, removes or edits Nearzero's runner or its files, which would cut Nearzero off this server.";
    }
  }
  return null;
}

// ---- Putting it together

/** The words after wrappers such as sudo, env and timeout: the command that really runs. */
export function unwrap(words: string[]): string[] {
  let rest = [...words];
  // Leading NAME=value assignments.
  while (rest.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0] as string))
    rest = rest.slice(1);
  for (let guard = 0; guard < 6 && rest.length > 0; guard++) {
    const name = (rest[0] as string).split("/").at(-1) as string;
    // `command -v docker` asks where a command is, like which.
    if (name === "command" && ["-v", "-V"].includes(rest[1] ?? ""))
      return ["which", ...rest.slice(2)];
    if (!PASS_THROUGH.has(name)) break;
    rest = rest.slice(1);
    if (name === "sudo") {
      while (rest.length > 0 && (rest[0] as string).startsWith("-")) {
        const flag = rest[0] as string;
        rest = rest.slice(
          [
            "-u",
            "-g",
            "-h",
            "-p",
            "-C",
            "-D",
            "-r",
            "-t",
            "-U",
            "--user",
            "--group",
            "--host",
            "--prompt",
            "--chdir",
          ].includes(flag)
            ? 2
            : 1,
        );
      }
    } else if (name === "timeout") {
      while (rest.length > 0 && (rest[0] as string).startsWith("-")) {
        rest = rest.slice(
          ["-s", "-k", "--signal", "--kill-after"].includes(rest[0] as string) ? 2 : 1,
        );
      }
      rest = rest.slice(1); // the duration
    } else if (name === "nice" || name === "ionice" || name === "stdbuf") {
      while (rest.length > 0 && (rest[0] as string).startsWith("-")) {
        rest = rest.slice(["-n", "-c", "-p"].includes(rest[0] as string) ? 2 : 1);
      }
    } else if (name === "env") {
      if (rest.length === 0) return ["env"];
      while (
        rest.length > 0 &&
        ((rest[0] as string).startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0] as string))
      ) {
        rest = rest.slice(["-u", "--unset", "-C", "--chdir"].includes(rest[0] as string) ? 2 : 1);
      }
      if (rest.length === 0) return ["env"];
    }
  }
  return rest;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);

/** The inner command of `bash -c '…'` or `docker exec <container> …`, or null. */
function innerCommand(words: string[]): string | null {
  const [name = "", ...args] = words;
  const base = name.split("/").at(-1) ?? name;
  if (SHELLS.has(base)) {
    const index = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
    if (
      index !== -1 &&
      args[index + 1] !== undefined &&
      args.slice(0, index).every((arg) => arg.startsWith("-"))
    ) {
      return args[index + 1] as string;
    }
    return null;
  }
  if ((base === "docker" || base === "podman") && args[0] === "exec") {
    let rest = args.slice(1);
    while (rest.length > 0 && (rest[0] as string).startsWith("-")) {
      const flag = rest[0] as string;
      rest = rest.slice(
        ["-u", "--user", "-w", "--workdir", "-e", "--env", "--env-file"].includes(flag) ? 2 : 1,
      );
    }
    rest = rest.slice(1); // the container
    return rest.length > 0 ? rest.map(shellQuoteWord).join(" ") : null;
  }
  return null;
}

function shellQuoteWord(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

/** Whether one simple command only looks. */
function segmentReads(segment: Segment, depth: number): boolean {
  for (const redirect of segment.redirects) {
    if (redirect.op === "<") continue;
    if ((redirect.op === ">&" || redirect.op === "<&") && /^\d$|^-$/.test(redirect.target))
      continue;
    if ([">", ">>", "&>", "&>>", ">|"].includes(redirect.op) && redirect.target === "/dev/null")
      continue;
    return false;
  }
  if (segment.background) return false;
  const words = unwrap(segment.words);
  if (words.length === 0)
    return (
      segment.words.length > 0 &&
      segment.words.every((word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
    );
  const inner = innerCommand(words);
  if (inner !== null) return depth < 3 && classifyAt(inner, depth + 1).kind === "read";
  const [name = "", ...args] = words;
  const base = name.split("/").at(-1) ?? name;
  if (!READ_COMMANDS.has(base)) return false;
  const rule = READ_WHEN[base];
  return rule ? rule(args) : true;
}

const matchesSecret = (path: string) => SECRET_PATHS.some((pattern) => pattern.test(path));

/** Names a secret file could have, to test globs against (cat .e?v, cat id_*, cat *.key). */
const SECRET_SAMPLES = [
  ".env",
  ".env.production",
  "app.env",
  "id_rsa",
  "id_ed25519",
  "server.key",
  "privkey.pem",
  "private_key.json",
  "credentials",
  "credentials.json",
  "client_secret.json",
  "secrets.yml",
  "shadow",
  "gshadow",
  "acme.json",
  "terraform.tfstate",
  ".bash_history",
  ".pgpass",
  ".netrc",
  ".git-credentials",
  ".htpasswd",
  ".my.cnf",
  "wp-config.php",
  "environ",
  "config.json",
];

function globRegex(glob: string): RegExp | null {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i] as string;
    if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (char === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end === -1) return null;
      const inside = glob
        .slice(i + 1, end)
        .replace(/^!/, "^")
        .replaceAll("\\", "\\\\");
      source += `[${inside}]`;
      i = end;
    } else source += char.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return null;
  }
}

/** `{a,b}` written out, one level at a time, at most 64 words. */
function expandBraces(word: string): string[] {
  const match = /\{([^{}]*,[^{}]*)\}/.exec(word);
  if (!match) return [word];
  const out: string[] = [];
  for (const part of (match[1] as string).split(",")) {
    out.push(
      ...expandBraces(
        word.slice(0, match.index) + part + word.slice(match.index + match[0].length),
      ),
    );
    if (out.length > 64) break;
  }
  return out.slice(0, 64);
}

/**
 * Whether a word may name a secret file: the path itself; what comes after `:` or `=`
 * (HEAD:.env, NAME=.env, file=…); braces written out; and a glob that one of the secret names
 * would match (a bare `*` doesn't pick up dot files, so `.env` only counts when the glob starts
 * with a dot).
 */
function isSecretPath(word: string): boolean {
  const paths = expandBraces(word).flatMap((path) => {
    const after = path
      .split(/[:=]/)
      .slice(1)
      .map((_, index, parts) => parts.slice(index).join(":"));
    return [path, ...after];
  });
  for (const path of paths) {
    if (matchesSecret(path)) return true;
    if (!/[*?[]/.test(path)) continue;
    const slash = path.lastIndexOf("/");
    const dir = path.slice(0, slash + 1);
    const name = path.slice(slash + 1);
    // A bare * or ? in an ordinary folder (cat /etc/nginx/sites-enabled/*) names no file in
    // particular; output redaction still hides what a secret file in there would show.
    if (!/[A-Za-z0-9_-]/.test(name.replace(/\[[^\]]*\]/g, ""))) continue;
    const pattern = globRegex(name);
    const dirPattern = /[*?[]/.test(dir) ? null : dir;
    for (const sample of SECRET_SAMPLES) {
      if (sample.startsWith(".") && !name.startsWith(".")) continue;
      if (!pattern?.test(sample)) continue;
      // A glob in the folder part too (/proc/*/environ, /home/*/.env): test with a stand-in.
      const folder = dirPattern ?? dir.replace(/\*|\?|\[[^\]]*\]/g, "x");
      if (matchesSecret(`${folder}${sample}`)) return true;
    }
    if (pattern === null && /\.env|id_|key|secret|credential|shadow/i.test(path)) return true;
  }
  return false;
}

/** The cloud's metadata service hands out the server's cloud credentials. */
const CLOUD_METADATA =
  /169\.254\.169\.254|169\.254\.170\.2|metadata\.google\.internal|100\.100\.100\.200|fd00:ec2::254|\[fd00:ec2::254\]/i;

/** A command that would show a secret file's contents (not just list it). */
function readsSecretFile(segments: Segment[]): boolean {
  return segments.some((segment) => {
    const words = unwrap(segment.words);
    const base = (words[0] ?? "").split("/").at(-1) ?? "";
    const inputs = segment.redirects.filter((r) => r.op === "<").map((r) => r.target);
    if (inputs.some(isSecretPath)) return true;
    if (words.some((word) => CLOUD_METADATA.test(word))) return true;
    // NAME=/srv/app/.env before the command: the command may read it through $NAME.
    if (segment.words.some((word) => /^[A-Za-z_]\w*=/.test(word) && isSecretPath(word)))
      return true;
    return !META_ONLY.has(base) && words.slice(1).some(isSecretPath);
  });
}

function classifyAt(command: string, depth: number): Classification {
  const text = command.trim();
  const lexed = lexShell(text);
  const plain =
    !lexed.substitution &&
    !lexed.grouping &&
    !lexed.unbalanced &&
    !lexed.segments.some((segment) =>
      segment.redirects.some((r) => r.op === "<<" || r.op === "<<<"),
    );
  const reads =
    plain &&
    lexed.segments.length > 0 &&
    lexed.segments.every((segment) => segmentReads(segment, depth));
  const refused = refusedReason(lexed.segments, text, reads);
  if (refused) return { kind: "refused", reason: refused };
  // Piping anything into a shell or an interpreter runs whatever arrived.
  for (let index = 1; index < lexed.segments.length; index++) {
    const before = lexed.segments[index - 1] as Segment;
    const words = unwrap((lexed.segments[index] as Segment).words);
    const base = (words[0] ?? "").split("/").at(-1) ?? "";
    if (
      before.pipesOut &&
      (SHELLS.has(base) || ["python", "python3", "perl", "ruby", "node", "php"].includes(base))
    ) {
      return {
        kind: "dangerous",
        reason: "It runs whatever the first command prints as a script, unchecked.",
      };
    }
  }
  for (const segment of lexed.segments) {
    const words = unwrap(segment.words);
    const inner = innerCommand(words);
    if (inner !== null && depth < 3) {
      const nested = classifyAt(inner, depth + 1);
      if (nested.kind === "refused" || nested.kind === "dangerous") return nested;
    }
    const reason = dangerousReason(words, text);
    if (reason) return { kind: "dangerous", reason };
    // Redirecting output over a critical file.
    if (
      segment.redirects.some(
        (redirect) =>
          [">", ">>", ">|", "&>"].includes(redirect.op) &&
          (CRITICAL_FILES.test(redirect.target) ||
            /^\/dev\/(sd|nvme|vd|xvd|hd|mmcblk)/.test(redirect.target)),
      )
    ) {
      return {
        kind: "dangerous",
        reason: "It overwrites a system file or a disk, which can lock everyone out or lose data.",
      };
    }
  }
  if (reads && readsSecretFile(lexed.segments)) {
    return { kind: "change", reason: null };
  }
  return { kind: reads ? "read" : "change", reason: null };
}

export function classifyCommand(command: string): Classification {
  return classifyAt(command, 0);
}
