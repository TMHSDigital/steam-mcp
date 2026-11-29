# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| 0.12.x  | Yes |
| 0.11.x  | No. Upgrade. |
| 0.10.x  | No. Upgrade. |
| 0.9.x   | No. Upgrade. |
| < 0.9.0 | No. Upgrade. Write tools in 0.8.0 and earlier send Partner API mutations with no confirmation gate. |

## Reporting a Vulnerability

Use GitHub private vulnerability reporting for this repository:

1. Open the Security tab on [TMHSDigital/steam-mcp](https://github.com/TMHSDigital/steam-mcp).
2. Choose Report a vulnerability and file a private advisory.

Do not file a public issue, discussion, or pull request that includes exploit details for an undisclosed vulnerability.

## Scope

The design is described under [Safety](README.md#safety) in the README. Reports we especially want:

- A way to make a write tool send without `dry_run: false` and `confirm: true`.
- A way to load the `mutations` or `deploy` toolsets, or run a live deploy, past their gates (toolset selection, `STEAM_MCP_READ_ONLY`, `STEAM_MCP_ENABLE_DEPLOY`, the agent-session check, the default-branch refusal, or the HTTP-mode restrictions).
- Bypasses of the HTTP transport's bearer token or Host/Origin check.
- Local file reads or writes outside what a tool documents, or past the path guard.
- An API key, cookie, or other secret reaching tool output, logs, or error text.
- Third-party text (reviews, Workshop items, news) that gets a write sent without the user's confirmation.

Out of scope: the behavior of Valve's own APIs, settings an operator turns on explicitly and that are documented as risky (for example `STEAM_MCP_ALLOW_AGENT_DEPLOY=1` or `STEAM_MCP_ALLOWED_HOSTS=*`), and the Steamworks terms risk of the opt-in Partner-admin process, which is documented in the README.

## Response window

We aim to acknowledge reports within 5 business days. We will keep the reporter updated as we reproduce, patch, and publish.

## Coordinated disclosure

This project follows coordinated disclosure. We typically request about 90 days to ship a patch and release notes before a public writeup. We will not share reporter contact details or unpublished technical detail outside of people who need them to fix the issue.

## Past advisories

| Advisory | Summary | Affected | Fixed in |
|----------|---------|----------|----------|
| [GHSA-cwcq-65mg-v26r](https://github.com/TMHSDigital/steam-mcp/security/advisories/GHSA-cwcq-65mg-v26r) | Ungated Steam Partner API write tools in the default MCP server bin | <= 0.8.0 | 0.9.0 |

## Acknowledgments

Reported by Syed Anas Mohiuddin, Independent Researcher, Maintainer of mcp-safeguard

Disclosed as part of an MCP-server security research effort.
