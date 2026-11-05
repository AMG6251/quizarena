# Security audit (Stage 3)

Carried out on November 5, 2026, on a Windows computer, against QuizArena as it was after Stage 2 and the AI quiz feature.

## Scope and method

Everything a player's browser can reach was in scope: the web page, the `/api` routes, every Socket.IO event, the load balancer and the optional AI quiz. Redis and Docker were checked only for how they're exposed.

Each attack is a script in `server/tools/attacks.js`. It starts a fresh server for every attack, runs it from one computer as one attacker would, and reports what got through. The same script was run before the fixes and after them, so every result below is measured, not estimated. Run it yourself with `node server/tools/attacks.js`.

The fixes are covered by 12 tests in `server/test/security.test.js`, so they can't quietly stop working.

## Summary

| # | Finding | Severity | Before | After |
| ---: | --- | --- | --- | --- |
| 1 | Rejected answers were written to the event log | High | 200 bad answers added 200 log entries (9.8 MB with large answers) | 0 entries |
| 2 | Messages up to 1 MB were accepted | Medium | An 879 KB message was processed | Connection closed above 16 KB |
| 3 | Unlimited game-code guessing | Medium | 1,000 of 1,000 guesses checked, about 14,000 a second. Reconnecting: 2,400 of 2,400 in about a second | 5 checked, then refused, and the connection closes after 10 wrong codes. Reconnecting: about 1,400 a minute at most |
| 4 | One connection could add unlimited players | Medium | 300 fake players from 1 connection | 5 a minute |
| 5 | One connection could create unlimited games | Medium | 200 games from 1 connection | 3 a minute |
| 6 | Unlimited connections from one address | Medium | 150 of 150 stayed open | 20 open per server, 50 at the balancer, and 120 new a minute at both |
| 7 | AI quiz cooldown skipped by reconnecting | Medium | 10 paid AI calls in a row | 1 |
| 8 | Any website could open a game connection | Low | Connection accepted, game created | Refused |
| 9 | Invisible characters allowed look-alike and blank names | Low | "Asha" and "Asha" + zero-width space both joined, and a name made only of zero-width spaces was accepted | Both refused |
| 10 | No security headers, and the server named its framework | Low | `X-Powered-By: Express`, none of the headers below | Banner removed, 4 headers added |
| 11 | Security logs named the load balancer, not the attacker | Medium | Every server event named the balancer's address | The real client address, through the PROXY protocol |
| 12 | Security logs hid or exaggerated floods | Medium | An 80-connection flood wrote no log line | All 31 refusals counted in 2 lines |

Findings 11 and 12 were found later, while building the Stage 4 detection rules. See "Found while building Stage 4" below.

Severity reflects a local quiz game with no accounts or money involved: "High" means one person could make the game unusable for everyone.

## Findings

### 1. Rejected answers were written to the event log (High)

**What happened.** The server wrote every answer to the shared event log first, and the game rules rejected it only when the event came back. An answer that could never count, such as a second answer, a choice that doesn't exist, or 50 KB of text, still became a permanent entry. 200 such answers added 200 entries. With large answers that was 9.8 MB of log for one game. Every server must replay the whole log to rebuild a game after a crash, so this attack slows down recovery and fills Redis's memory.

**Why it happened.** The design rule "servers never change a game directly, only through the log" was applied to *every* request, including ones that are obviously invalid.

```mermaid
sequenceDiagram
    participant P as Attacker's connection
    participant S as Game server
    participant L as Event log (every server replays it)

    rect rgb(255, 235, 235)
    Note over P,L: Before: write first, check later
    P->>S: answer "xxxx…" (50 KB, not a real choice)
    S->>L: append it
    L-->>S: event comes back
    S->>S: game rejects it, but it stays in the log
    end

    rect rgb(230, 245, 230)
    Note over P,L: After: check first
    P->>S: answer "xxxx…"
    S->>S: same checks as the game: refused
    S-->>P: "Choose one of the answers shown."
    Note over L: nothing written
    end
```

**Fix.** Before writing to the log, the server now runs the same checks the game will run later: is this a player in this game, is the question open, have they already answered, is the choice a real one. Joining, starting and moving on are checked the same way. The game still checks everything again when the event comes back, so the log stays the single source of truth. Timing isn't checked early, because only the log's clock decides that.

### 2. Messages up to 1 MB were accepted (Medium)

Socket.IO accepts messages up to 1 MB by default. The largest real message is a name or a topic, both under 1 KB. Combined with finding 1, each oversized answer went straight into the log.

**Fix.** The limit is now 16 KB. A larger message closes the connection.

### 3. Unlimited game-code guessing (Medium)

There are about 887 million possible codes, so guessing a specific game is unlikely. But nothing stopped one connection from checking about 14,000 codes a second. Each check is a Redis read, so guessing also puts load on the one part every game depends on.

**Fix.** Each connection may make 20 requests at once and then 10 a second, and may try to join 5 times a minute. After 10 wrong codes, the connection is closed. One address may open only 120 new connections a minute, so reconnecting doesn't reset the count.

A second attack closed and reopened the connection whenever it was cut off, trying 12 codes on each of 200 connections. Before the fixes, all 2,400 codes were checked in about a second. After them, 80 of the 200 connections were refused, and 1,397 codes were checked (about 11–12 per connection, because a request or two can arrive just before the connection closes). So one computer can now check about 1,400 codes a minute at most, instead of about 840,000.

### 4. One connection could add unlimited players (Medium)

One connection joined the same game 300 times as "bot0" to "bot299". A real lobby could be filled with fake or offensive names, up to the 2,000-player limit, so real players couldn't get in.

**Fix.** 5 joins per connection per minute, plus the connection limits in finding 6.

### 5. One connection could create unlimited games (Medium)

Each game takes memory on every server that loads it and a stream in Redis that lasts 2 hours. 200 games were created from one connection in a few seconds.

**Fix.** 3 games per connection per minute.

### 6. Unlimited connections from one address (Medium)

Limits per connection mean little if an attacker can open as many connections as they like. 150 connections from one address all stayed open.

**Fix.** Each server allows 20 open connections per address, and 120 new ones a minute. When many connections arrive at the same moment, they can all pass the first check before any is counted, which let 96 of 150 through during testing. So the count is checked again once each connection is set up, and extras are closed.

Behind the load balancer, every connection reaches a server from the balancer's own address, so a per-address limit on the servers would block everyone at once. The balancer therefore enforces 50 open connections and 120 new connections a minute per address too. A test with 70 connections through the Docker balancer refused the extra ones. (Stage 4 later fixed the address problem itself. See "Found while building Stage 4" below.)

### 7. AI quiz cooldown skipped by reconnecting (Medium)

The 15-second wait between AI quizzes was tied to the connection, so reconnecting reset it. 10 reconnects produced 10 paid AI calls. The daily limit of 50 still capped the cost, but one person could use it all up in under a minute.

**Fix.** The cooldown is now tied to the address, and AI quizzes also count towards the limit of 3 new games a minute.

### 8. Any website could open a game connection (Low)

Browsers let any web page open a WebSocket to any site. A page elsewhere could use its visitors' browsers to create games or join them in bulk. It couldn't take over anyone's game, because the secret tokens are kept in each tab's own storage, not in cookies.

**Fix.** Connections from a browser must come from a page on the same site. Programs that aren't browsers send no origin and are still allowed, which the load tests rely on. The development server on port 5173 is allowed through `ALLOWED_ORIGINS`.

### 9. Invisible characters allowed look-alike and blank names (Low)

"Asha" and "Asha" followed by an invisible zero-width space were treated as different names, so someone could pose as another player. A name made only of invisible characters was also accepted and showed as blank.

**Fix.** Names are normalized (for example, full-width letters become normal ones), and invisible and control characters are removed before checking.

### 10. No security headers, and the server named its framework (Low)

Every response said `X-Powered-By: Express`, and none of the usual protective headers were set.

**Fix.** The banner is removed. Every response now has:
- `Content-Security-Policy`: only the site's own scripts can run, fonts only from Google Fonts, and the page can't be shown inside another site's frame.
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: no-referrer`

The game was played in a browser after this change to confirm the page, its fonts and the live connection still work.

## Checked and not vulnerable

- **HTML in names.** A player named `<img src=x onerror=` was shown as plain text in the host's lobby, and no image element was created. React escapes text, and the new content policy would block inline scripts anyway.
- **Seeing the answer early.** The correct answer isn't sent until the question closes. An existing test checks this.
- **Claiming extra time or points.** Timing comes from the event log's clock and scores are calculated on the server. Existing tests cover this.
- **Taking over another player.** Reconnection tokens are random 122-bit values and are never sent to anyone else. An existing test checks this.

## Found while building Stage 4

Running the Stage 4 detection rules (the separate Security Sentinel project) on real logs from the Docker setup showed two more problems. Both are fixed.

### 11. Alerts named the load balancer, not the attacker (Medium)

The balancer only passes bytes along, so the game servers saw every connection as coming from the balancer's address (172.18.0.6). Every security event from a server named that address. The detection rules therefore blamed the balancer for code guessing, and one address couldn't be linked across the balancer's and the servers' logs. Per-address limits on the servers had to be turned off for the same reason.

```mermaid
flowchart LR
    subgraph before["Before"]
        direction LR
        c1["Attacker<br/>203.0.113.7"] --> b1["Balancer<br/>172.18.0.6"] --> s1["Server logs<br/>ip: 172.18.0.6"]
    end
    subgraph after["After"]
        direction LR
        c2["Attacker<br/>203.0.113.7"] --> b2["Balancer"] -- "PROXY TCP4 203.0.113.7 …" --> s2["Server logs<br/>ip: 203.0.113.7"]
    end
```

**Fix.** The balancer now uses the PROXY protocol: it starts each connection to a server with one line naming the real client, for example `PROXY TCP4 203.0.113.7 172.18.0.5 51234 3000`. A server reads that line only when `TRUST_PROXY_PROTOCOL=1` is set, and closes any connection that doesn't start with a valid one, because otherwise anyone could claim to be any address. That setting is safe in Docker because the servers have no published ports, so only the balancer can reach them. Servers now apply their own per-address limits in Docker as well, and every event from the balancer and the servers names the same client.

### 12. Security logs hid or exaggerated floods (Medium)

To stop a flood from flooding the log, the balancer reported only the first refused connection and then every 100th, counted since the balancer started. After one earlier test, a fresh flood of 80 connections wrote **no line at all**, so it was invisible to detection. A single server had the opposite problem: it wrote a line for every refused connection, so a flood would have flooded its log.

**Fix.** Both now write at most one line per address and problem every 10 seconds, with a `refused` count of the connections refused since the last line. Counts held back are written out every 10 seconds, so a short flood is counted in full. In the Stage 4 attack run, the log showed all 31 refused connections in 2 lines.

## Risks that remain

- **Redis has no password.** In Docker it's only reachable from this computer and the game's own network, but anything running on this computer could read every game, including answers and tokens. Before running this anywhere shared, set a Redis password and remove the port mapping.
- **In the local Docker setup, everyone shares one address.** Docker Desktop makes every connection from this computer appear to come from its own gateway address (172.18.0.1 here), so the limits per address apply to all local players together. On a real network each player would have their own address, which the PROXY protocol now passes through to the servers.
- **Trusting PROXY lines is only safe while the servers are hidden.** If a server's port were published, anyone could send a fake PROXY line. Only set `TRUST_PROXY_PROTOCOL` on servers the balancer alone can reach.
- **Several people on one network share an address.** A school or office behind one router counts as one address, so a large class could hit the 20-connection limit on a single server. It can be raised with `MAX_CONNECTIONS_PER_IP`.
- **The AI daily limit is per server.** With three servers the real cap is 150 quizzes a day. Sharing the count through Redis would fix this.
- **No HTTPS.** Everything runs on one computer. A public deployment would need TLS.
- **Redis is still a single point of failure** (see `docs/results.md`). Stopping Redis stops every game, and this audit doesn't change that.

## Security events for Stage 4

The fixes also write one line of JSON to the server output whenever a protection is triggered, for example:

```
{"log":"security","time":"2026-11-05T16:34:27.306Z","type":"too_many_connections","serverId":"balancer","ip":"::ffff:172.18.0.1","refused":30}
```

The types are `origin_blocked`, `too_many_connections`, `connecting_too_fast`, `rate_limited` and `code_guessing`. Stage 4's detection rules will read these lines.
