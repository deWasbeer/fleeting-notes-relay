# Fleeting Notes Relay (Obsidian plugin)

> **Get the app: [www.fleeting-notes.com](https://www.fleeting-notes.com)**: open it on your phone and add it to
> your home screen. Then make a connection key in the app under *Settings*. Help: [fleeting-notes.com/docs](https://www.fleeting-notes.com/docs/#obsidian).

[Fleeting Notes](https://www.fleeting-notes.com) is a small, privacy-first app for your phone: open it and catch a
thought before it's gone, as text, a checklist, a photo (of a paper note, a drawing, a whiteboard) or a voice
note, even offline. When you press Sync, the notes go to your Obsidian vault (and, if you like, Home Assistant).

This plugin is the Obsidian side. It brings those notes into your vault as Markdown files, on desktop and
mobile, with photos and recordings as attachments. Everything is **end-to-end encrypted** on your phone:
the server only relays ciphertext, keeps it in memory until your devices have it, and never stores or sees
your notes.

- **Push notes** are delivered once. Each one becomes a Markdown file in your vault, the plugin tells the
  server it arrived, and the app removes it from its list. The file in Obsidian is now the only copy, and
  the plugin never deletes it.
- **Sync notes** stay connected both ways. Edits in the app show up in Obsidian, and edits (or renames)
  in Obsidian go back to the app. If a note changed on both sides, the newest edit wins. If you delete a
  sync note on one side, it is deleted on the other side too (in Obsidian it goes to the trash you chose
  under *Settings → Files and links → Deleted files*).

## Network use, account and payments

**Account.** The plugin only works together with the Fleeting Notes app and needs a (free) Fleeting
Notes account on the server. The server is `https://www.fleeting-notes.com` by default; you can point
the plugin at another server in its settings.

**Network use.** The plugin talks only to that server. It syncs on startup, every 30 seconds while
Obsidian is open (configurable, `0` turns it off), and when you ask it to. No other services, no
telemetry.

**What is sent.** Only end-to-end encrypted ciphertext (AES-256-GCM). Notes, titles, voice recordings
and photos are encrypted on your devices before they leave them. The server relays the encrypted
messages, keeps them in memory until every device has picked them up, and then deletes them. It never
stores your notes and can't read them: the encryption key stays in the app and in this plugin's
`data.json` and is never sent to the server.

**What the server keeps.** Your email address, your devices and connections (Obsidian vaults) with the
time each was last seen, the connection keys in hashed form, and, on the free plan, the times of
your syncs from the app (to count the weekly limit), and for a paid plan the payment records
(plan, status, amount). Never the content of a note. See the
[privacy policy](https://www.fleeting-notes.com/privacy/).

**Payments.**

- Receiving and sending notes in Obsidian is free and is never counted.
- The free plan of the app allows 2 syncs per week from the phone (syncs that send notes). A paid plan
  removes that limit.
- If your account has no access to syncing at all, the plugin shows **Subscription needed** (in a
  notice and in the status bar). Nothing is lost: it keeps everything it still has to send and tries
  again later.

## Install

**From Obsidian (after approval):** open *Settings → Community plugins → Browse*, search for
**Fleeting Notes Relay**, install and enable it.

**Manual:** download `main.js`, `manifest.json` and `styles.css` from the latest
[GitHub release](https://github.com/deWasbeer/fleeting-notes-relay/releases) and copy them into
`<your vault>/.obsidian/plugins/fleeting-notes-relay/`. Restart Obsidian (or reload plugins), then
enable **Fleeting Notes Relay** under *Settings → Community plugins*.

**BRAT:** install the *Obsidian42 - BRAT* plugin, choose *Add beta plugin* and enter
`https://github.com/deWasbeer/fleeting-notes-relay`. BRAT installs it and keeps it up to date.

## Connect

1. In the Fleeting Notes app, open **Settings → Obsidian** and tap **Generate connection key** for
   Obsidian. It looks like `fnk_…….……`: the part before the dot identifies the connection, the part
   after the dot is your encryption key. Copy the whole thing.
2. In Obsidian, open *Settings → Fleeting Notes Relay*, paste it into **Connection key** and click
   **Test connection**. This checks the key with the server and that the encryption key belongs to
   your account (by comparing a fingerprint; the encryption key itself is never sent).
3. Click the ribbon icon (circular arrows), or run the command **Fleeting Notes Relay: Sync now**.

Keys from before end-to-end encryption (without the `.…` part) no longer work; the plugin tells you
to make a new one.

## Settings

| Setting | Default | |
|---|---|---|
| Server URL | `https://www.fleeting-notes.com` | |
| Connection key | – | `fnk_….…` from the app (Settings → Obsidian). Includes your encryption key, which stays on this device. |
| Notes folder | `Fleeting notes` | Pick any folder. It is created if it doesn't exist. |
| Attachments folder | empty | Where voice recordings and photos are saved. Empty = Obsidian's own attachment location (*Settings → Files and links*). |
| File names | Title | Or *Date + title* (`2026-11-29 Title`) |
| Extra tags | – | Comma-separated. Added on top of the template's tags. |
| Note template | minimal | See below |
| Auto-sync interval | 30 s | While Obsidian is open. `0` turns it off. |
| Sync on startup | on | |

### Note template

The default template only has the plugin's own keys and a tag:

```
---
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
${image}

${content}
```

You can use these placeholders: `${id} ${title} ${type} ${mode} ${pinned} ${created} ${updated}
${fn_updated} ${day} ${audio} ${image} ${content}`. If your template has no `${image}`, photos
are placed right after `${audio}` (or above `${content}`). Add your own keys as you like (for example
`day: ${day}`, or the keys an existing vault setup such as *Second Brain* expects).

If you saved a template in an earlier version, the plugin keeps using yours; *Reset to default* in the
settings switches to the new minimal one.

- Inside the frontmatter, values are quoted automatically, so don't put quotes around them yourself.
- The plugin always writes `fn_id`, `fn_type`, `fn_mode`, `fn_pinned`, `fn_updated` and `updated`, even
  if you remove them from the template. It uses `fn_id` to recognise its files.
- Any frontmatter you add to a file yourself is kept when the plugin updates that file. The plugin
  updates existing notes through Obsidian's own frontmatter API and only changes its own keys
  (`fn_*`, `updated`, missing template keys and tags); the note text below the frontmatter is
  replaced with the new version.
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
   recordings and photos travel inside the encrypted note and are saved into the attachments folder (or
   Obsidian's attachment location) and embedded above the text. Only after a note is written does the plugin confirm it to the server.
4. It encrypts and sends your queued changes to your other devices. A device that was connected
   since the last sync gets all your current sync notes.

Deleted sync notes are remembered for 90 days, so an old copy from another device can't bring them
back. Everything still to be sent is kept in `data.json`, so nothing is lost when Obsidian closes or
the server is unreachable.

If a note arrives that was encrypted with a different key (for example after you made a new key in
the app), the plugin leaves it on the server and asks you to make a new connection key.

You can move and rename the files freely. The plugin keeps track of them by `fn_id`.

The command **Send current note to the app (two-way sync)** turns the open note into a sync note. The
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
