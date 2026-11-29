# Fleeting Notes Sync (Obsidian plugin)

Brings the notes you capture in the **Fleeting Notes** app (text, voice and bullet notes) into your
Obsidian vault, on desktop and mobile.

- **Push notes** are delivered once. Each one becomes a Markdown file in your vault, the plugin tells the
  server it arrived, and the app removes it from its list. The file in Obsidian is now the only copy, and
  the plugin never deletes it.
- **Sync notes** stay connected both ways. Edits in the app show up in Obsidian, and edits (or renames)
  in Obsidian go back to the app. If a note changed on both sides, the newest edit wins. If you delete a
  sync note on one side, it is deleted on the other side too (in Obsidian it goes to the system trash).

## Install

**Manual:** download `main.js`, `manifest.json` and `styles.css` and copy them into
`<your vault>/.obsidian/plugins/fleeting-notes-sync/`. Restart Obsidian (or reload plugins), then
enable **Fleeting Notes Sync** under *Settings → Community plugins*.

**BRAT:** install the *Obsidian42 - BRAT* plugin, choose *Add beta plugin* and enter this plugin's
repository. BRAT installs it and keeps it up to date.

The *Second Brain* vault comes with the plugin already installed. You only need to enter your key.

## Connect

1. In the Fleeting Notes app, open **Settings → Obsidian** and tap **Generate connection key** for
   Obsidian. It looks like `fnk_…….……`: the part before the dot identifies the connection, the part
   after the dot is your encryption key. Copy the whole thing.
2. In Obsidian, open *Settings → Fleeting Notes Sync*, paste it into **Connection key** and click
   **Test connection**. This checks the key with the server and that the encryption key belongs to
   your account (by comparing a fingerprint; the encryption key itself is never sent).
3. Click the ribbon icon (circular arrows), or run the command **Sync fleeting notes now**.

Keys from before end-to-end encryption (without the `.…` part) no longer work; the plugin tells you
to make a new one.

## Network use and accounts

- The plugin talks only to the Fleeting Notes server you configure (`https://www.fleeting-notes.com`
  by default). It syncs on startup, every 30 seconds while Obsidian is open, and when you ask it to.
- **Notes are end-to-end encrypted on your devices** (AES-256-GCM). The server only relays the
  encrypted messages, keeps them in memory until every device has picked them up, and then deletes
  them. It never stores your notes and can't read them: the encryption key stays in the app and in
  this plugin's `data.json`.
- You need a Fleeting Notes account. After the beta, syncing is paid (€2/month or €20/year); the free
  plan allows 2 syncs a week from the app. Receiving notes in Obsidian is not counted. If your account
  has no access, the plugin shows a notice, keeps everything it still has to send, and tries again
  later.

## Settings

| Setting | Default | |
|---|---|---|
| Server URL | `https://www.fleeting-notes.com` | |
| Connection key | – | `fnk_….…` from the app (Settings → Obsidian). Includes your encryption key, which stays on this device. |
| Notes folder | `Notes/Fleeting notes` | Pick any folder. It is created if it doesn't exist. |
| Attachments folder | `System/Attachments/Fleeting` | Where voice recordings are saved |
| File names | Title | Or *Date + title* (`2026-11-29 Title`) |
| Extra tags | – | Comma-separated. Added on top of the template's tags. |
| Note template | Second Brain style | See below |
| Auto-sync interval | 30 s | While Obsidian is open. `0` turns it off. |
| Sync on startup | on | |

### Note template

The default template matches the Second Brain vault conventions:

```
---
day: ${day}
obsidianUIMode: preview
obsidianEditingMode: source
doctype: note
notetype: fleeting
fn_id: ${id}
fn_type: ${type}
fn_mode: ${mode}
fn_pinned: ${pinned}
created: ${created}
updated: ${updated}
fn_updated: ${fn_updated}
tags:
  - fleeting
---
${audio}

${content}
```

You can use these placeholders: `${id} ${title} ${type} ${mode} ${pinned} ${created} ${updated}
${fn_updated} ${day} ${audio} ${content}`.

- Inside the frontmatter, values are quoted automatically, so don't put quotes around them yourself.
- The plugin always writes `fn_id`, `fn_type`, `fn_mode`, `fn_pinned`, `fn_updated` and `updated`, even
  if you remove them from the template. It uses `fn_id` to recognise its files.
- Any frontmatter you add to a file yourself is kept when the plugin updates that file.
- The template text around `${content}` is not sent back to the server. Only the content is. If you
  change the template, edit existing sync notes only after they have been synced once with the new
  template.

## How syncing works

1. Sync notes you edited, renamed or deleted in Obsidian are queued. The note's title is the file name
   (without the date prefix when *Date + title* is used), and its last-edited time is the file's
   modification time.
2. The plugin asks the server what happened to the messages it sent earlier. Delivered ones are done;
   ones the server no longer has (e.g. after a server restart) are sent again.
3. It fetches its inbox, decrypts each note and writes it. Push notes are created once. For sync
   notes the newest edit wins. If a name is already taken, it adds ` 2`, ` 3` and so on. Voice
   recordings travel inside the encrypted note and are saved into the attachments folder and
   embedded above the text. Only after a note is written does the plugin confirm it to the server.
4. It encrypts and sends your queued changes to your other devices. A device that was connected
   since the last sync gets all your current sync notes.

Deleted sync notes are remembered for 90 days, so an old copy from another device can't bring them
back. Everything still to be sent is kept in `data.json`, so nothing is lost when Obsidian closes or
the server is unreachable.

If a note arrives that was encrypted with a different key (for example after you made a new key in
the app), the plugin leaves it on the server and asks you to make a new connection key.

You can move and rename the files freely. The plugin keeps track of them by `fn_id`.

The command **Send current note to Fleeting Notes (sync)** turns the open note into a sync note. The
note then also appears in the app.

The status bar shows the time of the last sync, or an error. Clicking it starts a sync. When there is
no network, the plugin quietly tries again at the next interval.

### Notes

- Use the plugin on **one device per vault**, or sync `data.json` together with the vault. If several
  devices with their own state write the same notes, you can end up with duplicate files.
- If a tracked sync file disappears while Obsidian is closed, the plugin stops tracking it but does not
  delete the note on the server. Only deletions that happen while the plugin is running are sent.

## Develop

```
npm install
npm run build   # type-check + bundle → main.js
npm test        # crypto test vectors, sync logic against an in-memory Obsidian + mock relay,
                # and an interop test against the real server (../server, local mode)
```
