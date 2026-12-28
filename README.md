# Aizen V16

WhatsApp group management bot (Node.js + Baileys 7.3.1), bot number 212691011002, owner 212624555480.
Baileys is an unofficial library: WhatsApp can restrict or ban numbers that use it.

## Deploy on Railway
1. Put `server.js`, `package.json` and this file in the GitHub repo, then deploy the repo (start: `npm start`).
2. Add a Volume mounted at `/app/data`. It holds the session and all settings.
3. Variables:
   - `ADMINS=212691011002,212624555480`
   - `DATA_DIR=/app/data`
   - `PAIR_KEY=` a long password you choose
   - `MENU_IMAGE=https://files.catbox.moe/cg1mnp.jpg`
   - `AUDIO_URL=` a direct mp3 link (optional)
4. Generate a domain, open it, enter PAIR_KEY and the bot number.
5. On the bot phone: Linked devices > Link with phone number > enter the code.

Or use QR: on the same page enter PAIR_KEY, press **Show QR**, and scan it with Linked devices. A new code appears every 30 seconds.

## Owner only (no prefix)
`groups` `bans` `9wd [name]` `unsuspend [name]` `ban <@user|number|group [name]>` `unban <...>` `kick <@user|number>` `.TANSIB <number>`
`Zarf` then `Zarf confirm` (only in a group where you are also an admin)

## Group admins and owners
`status` / `protect`, `antilink|antibot|antispam|antidelete on|off`, `welcome on|off|text`, `bye on|off|text`,
`warn @user [reason]`, `warnings`, `resetwarn @user`, `scan`, `mute` / `Sed` (close), `unmute` / `7el` (open)

## Anyone
`.menu` `.ping` `.audio`

## Limits
- The bot must be a group admin to kick, delete, or open/close a group.
- `antibot` is a guess based on the message id. It can miss bots or remove a real person.
- `antidelete` only knows the last 2000 messages since the last restart, and reposts text or captions, not media.
- `.menu` is an image with a text list, not a native list picker.
- Data files from the old version are not imported automatically.
