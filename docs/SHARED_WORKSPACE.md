# Shared Workspace 11.95.3

Install the VSIX on both computers and run **DevSnip Pro: Shared Workspace** in a trusted desktop VS Code window.

- **Create Workspace** starts a session, generates a workspace name and displays a random password. Click **Copy Password** and send it privately to teammates.
- **Join Workspace** offers **Password** and **ID + Password**. For the second option, ask the host to use **Copy ID** alongside **Copy Password**. Enter the eight-character ID and the matching password, then select **Join**. Both clients and the relay need version 11.95.1 or newer for ID matching. The workspace opens with your teammates and shared files.

The password grants editor access. The owner can change roles or remove a member in the Members list. Removing a member or switching someone to viewer rotates the password. Use the latest password when inviting someone else. A viewer can read and download files, chat and share snippets. An editor can also upload, change and delete files.

## Same Wi-Fi

The standard VSIX automatically starts an encrypted workspace on the creator’s computer. Keep the host panel open. The LAN workspace runs in memory. Closing the host panel, quitting its VS Code instance or confirming **Leave Workspace** ends the session and clears shared copies. Download anything you need to keep first. Guest **Leave Workspace** ends only that guest’s membership.

Discovery uses IPv4 multicast on 239.255.71.84 UDP 47832. The host answers a fresh challenge with a password-authenticated TLS certificate and an automatically selected TCP port. The joining client verifies the response before connecting over TLS. The password has 128 random bits. Presence uses temporary identifiers on 239.255.71.83 UDP 47831. Network traffic originates from the VS Code extension host, which may be remote in SSH or container windows.

## Sharing and editing

Choose **File** or **Folder** to review an upload. Check the selected files for sensitive data before sharing. Folder uploads skip hidden entries, symbolic links, common dependency and build directories, and some key files. They do not read .gitignore. Empty directories are implicit. Repeating an upload sends changed files only. Changed files transfer in full. Local edits require another upload. Local originals stay on disk.

Open a shared text file and save with Ctrl+S or Cmd+S. Clean editors refresh on remote saves. If the shared revision changes while you have a draft, copy the draft, reopen the latest file and merge. Right-click a file to download a copy. Save drafts before closing a panel. The search field covers paths, members and recent messages. Enter sends chat, Shift+Enter adds a line, and Ctrl+Enter or Cmd+Enter sends snippets.

Limits per workspace are 10,000 files and 300 MiB per file. Files above 16 MiB use local disk paths and 4 MiB chunks. Update both the host or relay and clients before sharing large files. Transfers can resume after a brief disconnect while the session stays active. LAN hosts store shared content in memory. The inline editor accepts UTF-8 text up to 2 MiB. Paths are NFC-normalized, use forward slashes and must avoid case collisions, Windows device names, reserved characters and trailing dots or spaces. Each path allows 512 UTF-16 code units and each component allows 240 UTF-8 bytes.

## Different networks for managed teams

A team administrator can supply a common WSS relay to all installations. Both users still see the same two buttons. The standard package defaults to LAN because this repository has no hosted relay endpoint.

1. Extract the companion relay ZIP to a server with Node.js 22.17 or newer. It includes the WebSocket dependency. Use a private persistent directory for the database.
2. Set WORKSPACE_DB to the absolute SQLite file path. Set TLS_CERT and TLS_KEY to the PEM certificate chain and private key for the reachable relay hostname. HOST defaults to 0.0.0.0 with TLS and PORT defaults to 8787. Start one process per database with `node scripts/workspace-server.cjs serve`. Alternatively, without TLS variables, put a WSS reverse proxy in front of the loopback-only listener. Allow upgrades, 23 MiB messages and idle periods above 30 seconds.
3. Distribute the same trusted `wss://` endpoint to both extension hosts through the managed environment variable `DEVSNIP_WORKSPACE_RELAY`, or add the top-level `workspaceRelay` URL to the team build's package.json before packaging. Restart VS Code after changing its environment. Use a private team network or access-controlled gateway. Anyone with relay access can create a new workspace. Joining an existing workspace requires its password.
4. Protect the relay's data directory and backups. The relay can read shared content. Workspace passwords are stored as digests on the server. Connections use a random device credential. The extension saves hosted sessions in VS Code SecretStorage for reconnection. Session credentials last 30 days. The owner should use **Leave Workspace** while online to close a hosted workspace and invalidate the password. Closing a hosted panel allows resuming later. Closing access leaves stored file and event data on the relay.

## Troubleshooting

- **Workspace unavailable** — Check the current password and confirm the host panel is open. Guest Wi-Fi isolation, VPNs and firewalls may block multicast or inbound connections. Allow local network access for VS Code. Use a managed relay when peers cannot reach one another.
- **Team build required** — A hosted password begins with R-. Both participants need the same managed relay. LAN passwords begin with L-.
- **Offline** — The client retries automatically. Check Wi-Fi or, for a managed endpoint, certificate trust, DNS and proxy access. After a partial folder transfer, re-share the folder to skip matching files.
- **Too many attempts** — Wait one minute before trying the current password again. The relay limits session starts by source address.

## Verification

Run `npm ci`, `npm run compile`, `npm run lint`, `npm run test:unit` and `npm run test:web:smoke` in the source checkout. Run `node scripts/test-one-click.cjs` with multicast enabled to exercise automatic creation, discovery, TLS, joining, editing, role changes, rotation, leave and invalidation. Run `node scripts/test-workspace.cjs` for the existing relay protocol, including large files, conflicting revisions and recovery.

Cross-device acceptance remains pending for macOS–Windows, macOS–Linux and Windows–Linux on both shared Wi-Fi and separate networks. Swap host roles, test network loss and recovery, verify downloaded file bytes, and check session closure on each machine.
