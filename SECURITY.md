# Security policy

## Reporting a vulnerability

Please report a security problem in Nearzero privately, through GitHub's private vulnerability reporting. Don't open a public issue, pull request or discussion about it.

1. Open the repository's **Security** tab and choose **Report a vulnerability**, or go straight to <https://github.com/Nearzero-systems/nearzero/security/advisories/new>.
2. Describe the problem: which part it is in (the console, the control plane, the runner, the installer or the image), the Nearzero version (under Settings → About in the console, and on the first line of every deployment log), what someone could do with it, and the steps to reproduce it.
3. Send it. Only you and the maintainers can see the report and the conversation on it.

The maintainers answer in the report, work on the fix there, and publish a GitHub security advisory when the fixed release is out. Say in the report if you would like to be credited in the advisory.

Please test only on servers you own or are allowed to test, and don't read, change or delete other people's data.

Problems in a third-party package or tool Nearzero includes (listed in [`THIRD_PARTY_NOTICES`](THIRD_PARTY_NOTICES)) belong with that project first. If one affects Nearzero, report that here too.

## Which versions get fixes

| Version | Security fixes |
| --- | --- |
| The newest release | Yes |
| Every older release | No. Upgrade to the newest release |

A fix ships as a new release. To get it, run the install command again on the server: it upgrades in place and keeps your settings and data.

```sh
curl -fsSL https://cdn.nearzero.dev/install.sh | sudo bash
```
