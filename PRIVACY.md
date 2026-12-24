# Privacy Policy

**Last Updated: December 2026**

## The short version

Your messages are end-to-end encrypted. The room's first key exists only in
your invite link, and later keys are created by the browsers in the room.
We cannot read them: not in transit, not at rest, not when our
server relays them. What we unavoidably see is rendezvous metadata: which
rooms connect (by a name derived from the link key, not the ID in your
link), when, and from which IP addresses.

## What is encrypted, and with what

- Every message, live draft, history sync page, and media chunk is
  AES-256-GCM encrypted. The first room key comes from your invite link's
  URL fragment (`#k=...`); later ones are random.
- URL fragments are never sent to any server by your browser.
- Messages are signed with a per-device key, so room members cannot forge
  each other's messages, edits, or deletions.
- Chat history and received media are also encrypted at rest in your
  browser's storage, using a key derived from the same link key.
- You can lock Mindline with a passkey. Your rooms on that device then
  open only after your fingerprint, face, or PIN. The passkey stays with
  your device or passkey provider; Mindline has no server that sees it.
- Anyone in a room can turn on disappearing messages. Each device then
  deletes every new message and its media when the chosen time is up.
  People in the room can still keep what they saw, for example with a
  screenshot.

The complete protocol and threat model: [docs/PROTOCOL.md](docs/PROTOCOL.md).

## What the signaling server sees

The signaling server introduces browsers to each other. It handles:

- Rendezvous names: a per-room value derived from the link key. The
  signaling server never sees the room ID in your link, so it cannot
  match a room to a URL someone saw.
- Device identifiers (random per-device fingerprints, not names)
- IP addresses and connection timing
- The IP addresses inside the WebRTC connection offers it relays between
  peers — that is what signaling is
- Encrypted payloads when a direct connection cannot be established and
  traffic must relay: ciphertext only, which it cannot decrypt or forge.
  On that path it also sees, per message, the sending device identifier
  and the size and timing of each ciphertext. Live drafts, history sync,
  and media never use this path, and the app shows you when the relay is
  carrying your messages.

It stores none of this. There is no database. Logs, if enabled by the
operator, contain at most the metadata listed above.

## What other parties see

- **Peers usually see each other's IP addresses.** Connections are direct
  browser-to-browser when the network allows, so anyone in the room learns
  your IP address, and you learn theirs. If that matters for who you talk
  to, use a VPN.
- **Cloudflare helps connections form.** Your browser asks Cloudflare's
  STUN server for your public address. When no direct path exists,
  Cloudflare's TURN relay carries the WebRTC traffic, which is already
  end-to-end encrypted; it sees both IP addresses and traffic volume, and
  the peers then do not learn each other's address. TURN credentials are
  handed out only once someone else is in your room.
- **Cloudflare fronts both the app and the signaling server.** It sees the
  same connection metadata the signaling server does — IP addresses,
  timing, which rendezvous names meet, the room ID in page URLs you load — plus ordinary web logs for page
  loads. It never sees message content or the link key.

- **GitHub, only if you ask.** The start page's "check it now" link
  fetches the published build list from GitHub (raw.githubusercontent.com),
  which sees your IP address and that you use Mindline. Nothing is sent
  unless you click it.

## What stays on your device

- Chat history (encrypted), received media (encrypted)
- The last 20 pages you opened, kept by the app's service worker so they
  load offline. A room's page holds its room ID and nothing from the
  conversation; burning the room or removing it from Recent rooms deletes
  it.
- Your display name and theme preference
- Room keys (non-extractable browser CryptoKeys) and your device keypair

Leaving a room with "burn" removes the keys, history, and media for that
room from your device. Other participants keep their copies. Burning is
per-room: it does not reset your device keypair, which is per-device,
not per-room.

## Honest caveats

- **The invite link is the room.** Anyone who obtains the full link can
  read everything, including history. Share it the way you would share the
  secret itself.
- **Browser sync can copy your keys.** If your browser syncs history or
  open tabs to a cloud account without end-to-end-encrypted sync, the
  invite link (key included) may land on that provider's servers.
- **Whoever you talk to keeps what you sent.** Past participants retain
  everything already synced to them.
- **Safari may evict storage.** Without the persistence permission, Safari
  deletes site storage (your keys and history) after 7 days without a
  visit.
- **Forward secrecy is scoped.** Room keys rotate when someone joins or
  leaves (PROTOCOL.md §1.4), so ciphertext the signaling operator archived
  while relaying stays unreadable even if the invite link later leaks.
  Rotation does **not** revoke the link itself: whoever holds it can still
  join (visibly, as a peer) and receive history; history stored on your
  device stays under a link-derived key; and a peer reachable only through
  the relay cannot receive rotations — the app shows this as "key rotation
  pending direct connection".

## What we never have

- Plaintext messages, drafts, or media, under any code path
- Accounts, emails, phone numbers, or names
- Analytics, tracking pixels, third-party scripts, or runtime CDN fonts

## Changes

This policy changes only alongside the open-source code that enforces it.
