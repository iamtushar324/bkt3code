# The hub

The hub is one T3 server that other T3 servers, called runners, are linked to. People open the hub
only. They see every runner, and nobody adds a runner on their own computer.

The hub does four things:

- **One list.** An admin links a runner once. Each signed-in person then gets it in the app.
- **Auto.** It places a new session on a runner that has the project, by load, and shows the reason.
- **A saved copy.** It keeps the chat and the code of each runner session for 30 days.
- **A move.** When a runner does not answer, a person can continue its session on another runner.

The code is in `apps/server/src/hub/` and `apps/web/src/hub/`. Runners use the normal server
links of T3 Code, so a runner needs no extra software and no second protocol.

## What it does not protect against

- **The hub's own machine.** The saved copy is a folder on the hub. Today the hub, its copy and the
  test runner are all on dev-server-1. When dev-server-1 fails, all of them are gone. The copy helps
  only when a runner on a different machine fails.
- **Sessions of the hub itself.** They are not copied: the copy would be on the same disk.
- **Work after the last save.** The hub looks for changes every 20 seconds and saves the files when a
  turn ends. What a stopped turn did after that is lost.
- **Things outside git.** Ignored files (`.env`), running processes, terminals and scheduled tasks do
  not move. The copy holds messages, not the full output of each tool.
- **Very long chats.** The copy keeps the newest 2,000 messages, 4 MB of text, and 200,000 characters
  of one message. The Hub page says when a chat did not fit. Files are not saved above 50 MB.

A move never starts alone. A network fault looks the same as a dead server, and two servers that
continue one session would both change code. A person decides, and the old runner is told not to
continue the session before the hub shows it as online again.

If the new runner does not answer during a move, the hub keeps the move open and holds the old runner.
It asks the new runner again until it gets an answer. The session can already be there, so nobody can
move it to a third runner until then. If the link of the new runner is gone, link it again.

There is one small gap. When a runner starts while the hub does not answer, it waits some seconds and
then starts normally. The hub stops a moved session on it at the next check.

## Turn it on

Set these on the hub server and restart it:

| Variable             | Value                                                                     |
| -------------------- | ------------------------------------------------------------------------- |
| `T3CODE_HUB_ENABLED` | `1`                                                                       |
| `T3CODE_HUB_URL`     | The https address of the hub, which the runners must reach                |
| `T3CODE_HUB_DIR`     | Optional. The folder of the saved copy; default `hub` in the state folder |

Without `T3CODE_HUB_ENABLED=1` the server behaves as it did before.

## Add a runner

1. Run the same T3 build on the new machine, with its own empty state folder and an https address that
   browsers can reach.
2. Give it the same Clerk settings as the hub. Open the runner and sign in as an organization admin. Then
   turn on **Settings → Users → Require Clerk identity**. It is off on a new server, and then only admins
   may open the runner.
3. Sign the agents in there (Claude, Codex) and add the repositories as projects. A session can only
   move to a runner that has a project of the same git repository.
4. On the runner, create a pairing link under **Settings → Sharing & access**. The code works for five
   minutes. The runner accepts the hub only when an organization admin created this code, and only while
   that person is an admin. A code of `t3 pair` names no person, so the runner refuses it. A server reads
   the roles from Clerk every two minutes, when somebody needs them. So a role change can take some
   minutes, and while Clerk does not answer the last known roles stay in use.
5. On the hub's own machine, link the runner. Type the line `<runner address> <code>` when it waits for
   input, then press Ctrl+D. The web app has the same under **Settings → Environments**, but only for a
   session with administrator access, which a normal sign-in does not have.

   ```bash
   t3 environment link --from - --access full-access --base-dir <base folder of the hub>
   ```

   The base folder is the `--base-dir` value of the hub's service, for stage `/home/ubuntu/.t3/stage-dev`.
   It is not the `userdata` folder in it.

6. Open **Hub**. The hub asks the runner every 20 seconds, and an open page asks the hub every 30 seconds.
   So the runner must show as online in about a minute.

The hub gives each person the projects on the runner that they have on the hub. It only adds access. When
a person loses a project on the hub, remove them from that project on each runner too.

On a hub, Auto is on for everybody. A person turns it off for their own browser under **Settings →
Environments → Load balancing**, or chooses a machine for one session.

Auto compares the machines that have the same git repository. When a person turned off **Settings →
General → Project grouping**, the projects must also have the same name on each machine.

Auto uses only the machines of the hub. Another connected machine, such as the server that the desktop app
starts on a person's own Mac, takes part only after that person gives it a preference there.

The desktop app works the same way, but it has no Clerk sign-in to show to a runner. The hub knows the
person from the app's own pairing and names that person to the runner. The runner accepts this only over
the hub's link, and only for a member of its own organization. Pair the desktop app with a code that a
signed-in person created: a code without a person cannot open a runner that asks people to sign in.

To take a runner out of Auto, turn off its switch on the Hub page. To remove it, remove its link. It still
asks the hub at each start which of its sessions moved.

## Move the hub to another server

The chats and code of the saved copy are in one folder, `T3CODE_HUB_DIR`. The links are in the state
folder of the hub.

1. Stop the hub service.
2. Copy its whole state folder to the new server, the hub folder included. A copy of a running
   database can be damaged, so stop it first.
3. Start the service there with the same `T3CODE_HUB_*` values, and point the domain to it.

Keep the domain. Each runner saves the hub address, and a new address reaches a runner only when the
hub contacts it.

## A Mac with an Intel processor as a runner

Nothing in the hub code depends on Linux or ARM. These limits come from T3 Code itself, and were read
from the source, not tested on a Mac:

- **No ready-made `t3` command.** The single-file build crashes at startup on Intel Macs, so the
  installer refuses it. Run the server with Node: `node apps/server/dist/bin.mjs serve`.
- **Install dependencies on the Mac.** `node-pty` and `koffi` contain machine code. A copy of
  `node_modules` from the Linux server does not work.
- **The CI artifact has no Mac resource monitor.** It contains the Linux one only. Build
  `native/resource-monitor` on the Mac, or that information is missing for the runner.
- **Start at boot** needs launchd. Our deploy scripts are for systemd. The Mac must not sleep, and the
  user must be logged in, because Claude keeps its sign-in in that user's Keychain.
- **No memory limits for agents.** These use systemd. A heavy build can slow the whole Mac.
- **File names.** The normal Mac disk does not separate upper and lower case. A repository with two
  names that differ only in case breaks there.
- **Updates.** Nothing installs new builds on the Mac. It must run the same build as the hub.
- **Ignored `.env` files** must be put there by hand.
