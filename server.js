import makeWASocket, {
  useMultiFileAuthState, DisconnectReason, jidNormalizedUser,
  Browsers, normalizeMessageContent,
} from '@whiskeysockets/baileys'
import express from 'express'
import pino from 'pino'
import QRCode from 'qrcode'
import fs from 'node:fs'
import path from 'node:path'

// ---------- config ----------
const DATA = process.env.DATA_DIR || './data'
const AUTH = path.join(DATA, 'auth')
const digits = s => String(s || '').replace(/\D/g, '')
const ENV_OWNERS = (process.env.ADMINS || '212624555480').split(',').map(digits).filter(Boolean)
const MENU_IMAGE = process.env.MENU_IMAGE || ''
const AUDIO_URL = process.env.AUDIO_URL || ''
const PAIR_KEY = process.env.PAIR_KEY || ''
fs.mkdirSync(DATA, { recursive: true })

// ---------- storage ----------
const load = (f, d) => {
  try { return { ...d, ...JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')) } }
  catch (e) { if (e.code !== 'ENOENT') console.error('cannot read', f, e.message); return d }
}
const save = (f, v) => {
  const p = path.join(DATA, f)
  fs.writeFileSync(p + '.tmp', JSON.stringify(v, null, 2))
  fs.renameSync(p + '.tmp', p)
}
const bans = load('bans.json', { numbers: [], groups: [], suspended: [] })
const protect = load('protect.json', {})
const admins = load('admins.json', { owners: [] })
const saveBans = () => save('bans.json', bans)
const saveProtect = () => save('protect.json', protect)
const guard = g => (protect[g] ??= {
  antilink: false, antibot: false, antispam: false, antidelete: false,
  welcome: false, bye: false,
  welcomeText: 'Welcome @user to @group', byeText: 'Goodbye @user', warns: {},
})
const owners = () => new Set([...ENV_OWNERS, ...admins.owners])
const add = (list, v) => { if (!list.includes(v)) list.push(v) }
const drop = (list, v) => { const i = list.indexOf(v); if (i >= 0) list.splice(i, 1) }

// ---------- identity (WhatsApp uses both phone ids and hidden "LID" ids) ----------
let sock
const norm = j => (j ? jidNormalizedUser(j) : '')
const isPn = j => j.endsWith('@s.whatsapp.net')
const num = j => digits(norm(j).split('@')[0])
async function idsOf(...jids) {
  const out = new Set(jids.filter(Boolean).map(norm))
  for (const j of [...out]) {
    if (!j.endsWith('@lid')) continue
    const pn = await sock.signalRepository?.lidMapping?.getPNForLID(j).catch(() => null)
    if (pn) out.add(norm(pn))
  }
  return [...out]
}
const phonesOf = ids => ids.filter(isPn).map(num)
const isOwner = ids => phonesOf(ids).some(n => owners().has(n))
const isBanned = ids => ids.some(j => bans.numbers.includes(num(j)))

// member entry of a group that matches any of the ids
const memberIds = p => [p.id, p.lid, p.phoneNumber].filter(Boolean).map(norm)
const findMember = (meta, ids) => meta.participants.find(p => memberIds(p).some(i => ids.includes(i)))
const botIds = () => [sock.user?.id, sock.user?.lid].filter(Boolean).map(norm)

// ---------- helpers ----------
const send = (chat, text, mentions = []) => sock.sendMessage(chat, { text, mentions })
const react = (m, emoji) => sock.sendMessage(m.key.remoteJid, { react: { text: emoji, key: m.key } })
const at = j => '@' + norm(j).split('@')[0]

async function kick(group, jid) {
  const res = await sock.groupParticipantsUpdate(group, [jid], 'remove')
  if (res?.[0]?.status && res[0].status !== '200') throw new Error('WhatsApp refused: ' + res[0].status)
}

async function warn(chat, jid, reason) {
  const g = guard(chat)
  const n = (g.warns[jid] || 0) + 1
  g.warns[jid] = n
  saveProtect()
  await send(chat, `⚠️ ${at(jid)} warning ${Math.min(n, 3)}/3${reason ? ': ' + reason : ''}`, [jid])
  if (n >= 3) {
    await kick(chat, jid)
    delete g.warns[jid]
    saveProtect()
  }
}

const cache = new Map() // recent messages, for antidelete and resends
const spam = new Map()
const zarfPending = new Map()

const textOf = c => c?.conversation || c?.extendedTextMessage?.text ||
  c?.imageMessage?.caption || c?.videoMessage?.caption || c?.documentMessage?.caption || ''

const MENU = `「 AIZEN V16 」
*main*: .menu · .ping
*media*: .audio
*groups (admins)*: status · antilink · antibot · antispam · antidelete · welcome · bye · warn · warnings · resetwarn · scan · mute · unmute · 7el · Sed
*owner*: groups · bans · protect · Zarf · kick · 9wd · unsuspend · ban · unban · .TANSIB`

// ---------- commands ----------
async function command(m, text, ctx) {
  const { chat, isGroup, ids, owner, meta } = ctx
  const [word, ...rest] = text.trim().split(/\s+/)
  const cmd = word.toLowerCase()
  const arg = rest.join(' ').trim()
  const a = arg.toLowerCase()
  const info = m.message.extendedTextMessage?.contextInfo
  const mentioned = info?.mentionedJid?.[0]
  const sender = m.key.participant || chat
  const admin = owner || (isGroup && !!findMember(meta, ids)?.admin)

  // tools: anyone
  if (cmd === '.ping') {
    const ms = Math.max(0, Date.now() - Number(m.messageTimestamp) * 1000)
    await react(m, '🌐')
    return send(chat, `┌───「 AIZEN V16 」───┐\n🔵 Pong!\n⚡ ${ms}ms\n🤖 Online\n⏱ ${Math.floor(process.uptime())}s\n└───`)
  }
  if (cmd === '.menu') {
    await react(m, '⚡')
    return MENU_IMAGE
      ? sock.sendMessage(chat, { image: { url: MENU_IMAGE }, caption: MENU })
      : send(chat, MENU)
  }
  if (cmd === '.audio') {
    if (!AUDIO_URL) return send(chat, 'AUDIO_URL is not set.')
    await react(m, '🎵')
    return sock.sendMessage(chat, { audio: { url: AUDIO_URL }, mimetype: 'audio/mpeg' })
  }

  // target of kick/ban/warn: mention, quoted message, or typed number
  const targetJid = mentioned || info?.participant ||
    (/^\+?\d[\d\s-]{7,}$/.test(arg) ? digits(arg) + '@s.whatsapp.net' : null)
  const targetIds = targetJid ? await idsOf(targetJid) : []
  const targetMember = isGroup && targetJid ? findMember(meta, targetIds) : null

  const groupByName = async name => {
    const all = Object.values(await sock.groupFetchAllParticipating())
    const hits = all.filter(g => g.subject.toLowerCase() === name.toLowerCase())
    if (hits.length === 1) return hits[0].id
    await send(chat, hits.length ? 'More than one group has that name. Send the command inside the group.' : 'Group not found.')
    return null
  }
  const botIsAdmin = () => !!findMember(meta, botIds())?.admin
  const needBotAdmin = async () => botIsAdmin() || (await send(chat, 'Make me a group admin first.'), false)

  // owner only
  if (owner) {
    if (cmd === '.tansib') {
      const n = digits(arg)
      if (n.length < 8) return send(chat, 'Usage: .TANSIB 2126xxxxxxxx')
      add(admins.owners, n); save('admins.json', admins)
      return react(m, '✅')
    }
    if (cmd === 'groups' && !arg) {
      const all = Object.values(await sock.groupFetchAllParticipating())
      await react(m, '🗂️')
      return send(chat, all.map(g => '• ' + g.subject).join('\n') || 'No groups.')
    }
    if (cmd === 'bans' && !arg) {
      await react(m, '♟️')
      return send(chat, `Numbers: ${bans.numbers.join(', ') || '-'}\nBanned groups: ${bans.groups.join(', ') || '-'}\nSuspended: ${bans.suspended.join(', ') || '-'}`)
    }
    if (cmd === '9wd' || cmd === 'unsuspend') {
      const g = !a || a === 'group' ? (isGroup ? chat : null) : await groupByName(arg)
      if (!g) return
      if (cmd === '9wd') { add(bans.suspended, g); saveBans(); return react(m, '💀') }
      drop(bans.suspended, g); saveBans(); return react(m, '♻️')
    }
    if (cmd === 'ban' || cmd === 'unban') {
      const list = cmd === 'ban' ? add : drop
      const done = cmd === 'ban' ? '⛔' : '✅'
      if (a === 'group' || a.startsWith('group ')) {
        const name = arg.slice(5).trim()
        const g = name ? await groupByName(name) : (isGroup ? chat : null)
        if (!g) return
        list(bans.groups, g); saveBans(); return react(m, done)
      }
      if (!targetJid) return
      if (cmd === 'ban' && isOwner(targetIds)) return send(chat, 'Owners cannot be banned.')
      const nums = phonesOf(targetIds).length ? phonesOf(targetIds) : [num(targetJid)]
      nums.forEach(n => list(bans.numbers, n))
      saveBans(); return react(m, done)
    }
    if (cmd === 'kick' && isGroup && targetJid) {
      if (!await needBotAdmin()) return
      if (!targetMember) return send(chat, 'That number is not in this group.')
      if (isOwner(memberIds(targetMember))) return send(chat, 'Owners cannot be kicked.')
      await kick(chat, targetMember.id)
      return react(m, '👢')
    }
    if (cmd === 'zarf' && isGroup && (!a || a === 'confirm')) {
      // mass removal: owner who is also an admin of this group, and confirmed
      if (!findMember(meta, ids)?.admin) return send(chat, 'Zarf only works in a group where you are an admin.')
      if (!await needBotAdmin()) return
      const list = meta.participants.filter(p => !p.admin && !isOwner(memberIds(p))).map(p => p.id)
      if (a !== 'confirm') {
        zarfPending.set(chat, Date.now())
        return send(chat, `This removes ${list.length} members. Send "Zarf confirm" within 30 seconds.`)
      }
      if (Date.now() - (zarfPending.get(chat) || 0) > 30000) return send(chat, 'Send "Zarf" first.')
      zarfPending.delete(chat)
      for (let i = 0; i < list.length; i += 5) {
        await sock.groupParticipantsUpdate(chat, list.slice(i, i + 5), 'remove')
        await new Promise(r => setTimeout(r, 2000))
      }
      return react(m, '💀')
    }
  }

  // group protection: group admins and owners
  if (!isGroup || !admin) return
  const g = guard(chat)
  if ((cmd === 'status' || cmd === 'protect') && !arg) {
    await react(m, '🛡️')
    return send(chat, ['antilink', 'antibot', 'antispam', 'antidelete', 'welcome', 'bye']
      .map(k => `${k}: ${g[k] ? 'on' : 'off'}`).join('\n') + `\nclosed: ${meta.announce ? 'yes' : 'no'}`)
  }
  if (['antilink', 'antibot', 'antispam', 'antidelete', 'welcome', 'bye'].includes(cmd)) {
    if (a === 'on' || a === 'off') {
      g[cmd] = a === 'on'; saveProtect()
      return react(m, g[cmd] ? '✅' : '❎')
    }
    if (arg && (cmd === 'welcome' || cmd === 'bye')) {
      g[cmd + 'Text'] = arg; saveProtect()
      return react(m, '✅')
    }
    return
  }
  const gate = { sed: ['announcement', '🪫'], mute: ['announcement', '🔇'],
    '7el': ['not_announcement', '🔋'], unmute: ['not_announcement', '🔊'] }[cmd]
  if (gate && !arg) {
    if (!await needBotAdmin()) return
    await sock.groupSettingUpdate(chat, gate[0]) // WhatsApp itself enforces this
    return react(m, gate[1])
  }
  if (cmd === 'warn' && targetMember) {
    if (targetMember.admin || isOwner(memberIds(targetMember))) return
    if (!await needBotAdmin()) return
    await react(m, '⚠️')
    return warn(chat, norm(targetMember.id), arg.replace(/@\d+/g, '').trim())
  }
  if (cmd === 'warnings' && !arg) {
    const rows = Object.entries(g.warns)
    await react(m, '📋')
    return send(chat, rows.map(([j, n]) => `${at(j)}: ${n}/3`).join('\n') || 'No warnings.', rows.map(r => r[0]))
  }
  if (cmd === 'resetwarn' && targetMember) {
    delete g.warns[norm(targetMember.id)]; saveProtect()
    return react(m, '♻️')
  }
  if (cmd === 'scan' && !arg) {
    await react(m, '🔍')
    // every participant, admins included; device 0 is the phone, anything else is linked
    const devices = await sock.getUSyncDevices(meta.participants.map(p => p.id), false, false)
    const count = new Map()
    for (const d of devices) if (d.device) (count.get(d.user) ?? count.set(d.user, new Set()).get(d.user)).add(d.device)
    const hits = meta.participants
      .filter(p => !findMember({ participants: [p] }, botIds()) && !isOwner(memberIds(p))) // skip bot and owners
      .map(p => ({ p, n: Math.max(0, ...memberIds(p).map(i => count.get(i.split('@')[0])?.size || 0)) }))
      .filter(x => x.n)
    const lines = list => list.map(x => `• ${at(x.p.id)} (${x.n})`).join('\n') || '-'
    return send(chat,
      `🔍 Linked devices: ${hits.length}\n\n*Admins*\n${lines(hits.filter(x => x.p.admin))}\n\n*Members*\n${lines(hits.filter(x => !x.p.admin))}`,
      hits.map(x => x.p.id))
  }
}

// ---------- incoming messages ----------
async function onMessage(m) {
  const chat = m.key.remoteJid
  if (!m.message || m.key.fromMe || !chat || chat === 'status@broadcast') return
  const content = normalizeMessageContent(m.message)
  const isGroup = chat.endsWith('@g.us')
  const ids = isGroup
    ? await idsOf(m.key.participant, m.key.participantAlt)
    : await idsOf(chat, m.key.remoteJidAlt)
  const owner = isOwner(ids)

  if (!owner && (isBanned(ids) || bans.groups.includes(chat) || bans.suspended.includes(chat))) return

  // deleted message
  const proto = content?.protocolMessage
  if (proto?.type === 0 && proto.key?.id) {
    const old = cache.get(chat + proto.key.id)
    if (isGroup && protect[chat]?.antidelete && old) {
      const who = m.key.participant
      const author = old.key.participant
      await send(chat, `🗑️ ${at(who)} deleted a message from ${at(author)}:\n${textOf(normalizeMessageContent(old.message)) || '(media)'}`, [who, author])
    }
    return
  }
  cache.set(chat + m.key.id, m)
  if (cache.size > 2000) cache.delete(cache.keys().next().value)

  const text = textOf(content)
  let meta = null
  if (isGroup) {
    const g = protect[chat]
    const guarded = g && (g.antilink || g.antibot || g.antispam)
    if (!guarded && !text) return
    meta = await sock.groupMetadata(chat)
    const me = findMember(meta, ids)
    const botAdmin = !!findMember(meta, botIds())?.admin
    if (guarded && botAdmin && !owner && me && !me.admin) {
      const remove = () => sock.sendMessage(chat, { delete: m.key })
      if (g.antilink && /(https?:\/\/|www\.|chat\.whatsapp\.com\/|wa\.me\/)/i.test(text)) {
        await remove(); return kick(chat, me.id)
      }
      // guess only: many unofficial libraries use this message id shape
      if (g.antibot && /^BAE5[0-9A-F]{12}$/.test(m.key.id)) return kick(chat, me.id)
      if (g.antispam) {
        const k = chat + me.id
        const now = Date.now()
        const times = [...(spam.get(k) || []).filter(t => now - t < 3000), now]
        spam.set(k, times)
        if (times.length >= 3) { spam.delete(k); await warn(chat, norm(me.id), 'spam') }
      }
    }
  }
  if (text) await command({ ...m, message: content }, text, { chat, isGroup, ids, owner, meta })
}

async function onParticipants({ id, participants, action, author, authorPn }) {
  if (bans.groups.includes(id) || bans.suspended.includes(id)) return
  const jids = participants.map(p => (typeof p === 'string' ? p : p.id))
  if (action === 'promote' || action === 'demote') {
    const by = author || authorPn
    for (const j of jids) {
      await send(id, `${by ? at(by) : 'Someone'} ${action}d ${at(j)}`, [by, j].filter(Boolean))
    }
    return
  }
  const g = protect[id]
  const key = action === 'add' ? 'welcome' : action === 'remove' ? 'bye' : null
  if (!key || !g?.[key]) return
  const { subject } = await sock.groupMetadata(id)
  for (const j of jids) {
    await send(id, g[key + 'Text'].replaceAll('@user', () => at(j)).replaceAll('@group', () => subject), [j])
  }
}

// ---------- connection ----------
let connected = false
let qr = null
async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH)
  sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.ubuntu('Chrome'),
    qrTimeout: 30000, // a new QR code every 30 seconds
    getMessage: async key => cache.get(key.remoteJid + key.id)?.message,
  })
  sock.ev.on('creds.update', saveCreds)
  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr: newQr }) => {
    if (newQr) qr = newQr
    if (connection === 'open' || connection === 'close') qr = null
    if (connection === 'open') { connected = true; console.log('connected') }
    if (connection !== 'close') return
    connected = false
    const code = lastDisconnect?.error?.output?.statusCode
    console.log('closed', code)
    if (code === DisconnectReason.loggedOut) fs.rmSync(AUTH, { recursive: true, force: true })
    setTimeout(() => start().catch(console.error), 3000)
  })
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const m of messages) await onMessage(m).catch(e => console.error('message:', e.message))
  })
  sock.ev.on('group-participants.update', u => onParticipants(u).catch(e => console.error('group:', e.message)))
}

// ---------- pairing page (needs PAIR_KEY) ----------
const app = express()
app.use(express.urlencoded({ extended: false }))
app.get('/', (req, res) => res.send(
  `<h3>Aizen: ${connected ? 'connected' : 'not connected'}</h3>
  <form method="post" action="/pair">
  <input name="key" type="password" placeholder="PAIR_KEY">
  <input name="number" placeholder="212691011002">
  <button>Get pairing code</button></form>
  <h4>Or scan a QR code</h4>
  <input id="k" type="password" placeholder="PAIR_KEY"> <button onclick="show()">Show QR</button>
  <p id="s"></p><img id="q" width="300" hidden>
  <script>
  let timer
  async function show() {
    clearTimeout(timer)
    let again = true
    try {
      const r = await fetch('/qr', { method: 'POST', body: new URLSearchParams({ key: k.value }) })
      if (r.status === 403) { again = false; q.hidden = true; s.textContent = 'Wrong key, or PAIR_KEY is not set.' }
      else {
        const d = await r.json()
        q.hidden = !d.image
        if (d.image) q.src = d.image
        s.textContent = d.connected ? 'Connected.' : d.image ? 'Scan with Linked devices. It changes every 30 seconds.' : 'Waiting for a QR code...'
        again = !d.connected
      }
    } catch { s.textContent = 'No answer, trying again...' }
    if (again) timer = setTimeout(show, 3000)
  }
  </script>`))
app.post('/qr', async (req, res) => {
  if (!PAIR_KEY || req.body.key !== PAIR_KEY) return res.status(403).end()
  res.set('Cache-Control', 'no-store')
  res.json({ connected, image: qr ? await QRCode.toDataURL(qr, { width: 300 }) : null })
})
app.post('/pair', async (req, res) => {
  if (!PAIR_KEY || req.body.key !== PAIR_KEY) return res.status(403).send('Wrong key, or PAIR_KEY is not set.')
  if (sock.authState.creds.registered) return res.send('Already linked.')
  try { res.send('Code: ' + await sock.requestPairingCode(digits(req.body.number))) }
  catch { res.status(500).send('Failed. Wait a few seconds and try again.') }
})

await start()
app.listen(process.env.PORT || 3000)
