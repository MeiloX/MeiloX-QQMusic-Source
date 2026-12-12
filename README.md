# MeiloX QQ Music Source

A standalone source plugin for [MeiloX](https://github.com/NEORUAA/MeiloX).

QQ Music recommendations, radio, search, podcasts, lyrics and personal library for MeiloX.
Signed-in listeners can view their activity and cloud library, manage playlists, read and
reply to comments, and use private text conversations. The source verifies playlist
ownership before editing. Creating a private playlist and reordering a complete playlist
use QQ Music's visibility and sequence settings.

Version 0.3 adapts the MIT-licensed [qmweb-sign](https://github.com/jixunmoe/qmweb-sign)
AG1 protocol with synchronous SHA-1/AES-GCM and binary response decoding. The source
is pinned to commit `15305a3cc39f80eb1646ab2bae46468231765736`.
It requires a MeiloX API 2 host with `secureRandomBase64`, Base64 HTTP responses,
and the `qqmusic.qrLogin` effect.
The installable [`qq-music.meisource`](qq-music.meisource) includes its dependencies.

## Configure

1. Import the package in Settings → General → Audio Sources. Review the requested
   domains when updating, including the declared audio CDN.
2. Choose **扫码登录** in the source settings or account page.
   Open **扫一扫** in QQ, WeChat, or QQ Music, scan the QR code, and confirm the
   authorization. MeiloX verifies the account before saving the new session.
3. Select QQ Music from the source menu.

Existing QQ Music web sessions and manual configuration remain available.
Sign in at `https://y.qq.com/` in a desktop
browser, open DevTools → Network, and copy the complete **Request Headers → Cookie**
from a request to `u.y.qq.com` or `c.y.qq.com` into the QQ source's Cookie field.
Leave account ID blank when the Cookie contains `uin`/`wxuin`/`p_uin`; otherwise
enter the ID from the same session. Long WeChat IDs remain strings. Changing the
manual Cookie replaces a previously saved session.

This is the user's own web session, not a QQ password. MeiloX encrypts the source
configuration with Android Keystore. The adapter sends it only to the exact QQ API
hosts; artwork/audio requests never receive the Cookie. Renew the session when QQ
rejects authorization.

## App login contract

The `account/login` route exposes `login.appQrLogin`, `login.sessionState` and
`login.logout`. The source obtains a QR code from QQ Music and presents it
through the host's `qqmusic.qrLogin` effect. After the user approves on the
scanning device, the source exchanges the QR authorization and verifies the
account through the `userid=0` self-profile endpoint. Existing credentials stay
active until verification succeeds. The authorization is bound to its QR and
source session.

`sessionState` reports `mobile` for App sign-in and `web` for legacy sessions.
Logout clears the active session and leaves a previously configured Cookie
inactive until it is edited. MeiloX encrypts the app credential and legacy
configuration in source storage. Website account and library calls use the
issued credential with QQ Music's legacy cookie names.

Web and WeChat sign-in open QQ Music’s authorization flow through the host’s
`web.auth` effect. Cookie import and successful web sign-in verify the candidate
account before replacing the saved session.

## Personalized home

After sign-in, **每日30首** opens the day's playlist from QQ Music. **猜你喜欢**
previews tracks from the account's personal station. Tap a song to play it or
open **私人电台** for continuous playback. **相似歌曲电台** starts from a recent track. Swipe the top row to browse the
account's **新发风向** release mix, weekly listening chart and last month's
listening chart when QQ supplies them. A dated chart always opens that month's
ranking. Empty charts are hidden. The account's **我的听歌排行** page also lets you
browse the weeks and months retained by QQ Music. It opens on the current
period and displays play counts for the dates you select.

**最近播放** opens listening history. **我喜欢** opens the account's favorites
playlist, and a followed artist's card opens their artist page. Signed-out
listeners can browse public recommendations, new songs and albums.

When a QQ track finishes or the listener changes tracks, MeiloX sends the
listened time to QQ Music and updates the account's recent songs. Paused time
and seeking do not count toward the reported duration. This requires a host
that supports the `history.recordPlaybackDuration` action independently.

## Discovery, library and account

- **添加到歌单** lists **我喜欢** and your own playlists, including private ones.
  Changes to **我喜欢** use the same favorite state as the player. Adding a track
  that is already in a playlist keeps the existing entry.
- Search offers hot queries, playlist categories, charts and podcast search. Stations
  open a playable queue. Podcasts open a show with paginated episodes.
- The song information page includes tags, related songs and playlists. QQ Music links
  open their track, artist, album, playlist or chart in the source.
- The cloud library lists the account's files. Entries matched to the catalog can play.
- Listening reports show the date range supplied by QQ. Weekly and monthly rankings open
  on the account page. Partial months use their available dates.
- Supported tracks, albums and playlists offer comments, replies and likes. Private
  messages use the current account's QQ Music conversations and text receipts.

## Playback

Playback uses QQ Music's Android stream API for App sessions and the website API
for legacy web sessions. MeiloX requests the current account's authorized audio
in the selected quality and checks the formats listed by
QQ's catalog against the current session before offering them. If QQ refuses a
format, MeiloX can try a lower one and displays the quality it plays. Playback rejects
trial segments. Audio uses `NO_STORE` and plays directly from QQ Music. The audio grant
`*.stream.qqmusic.qq.com` covers QQ Music's regional and nested CDN hosts. Matching
requires a complete DNS-label boundary and excludes the apex `stream.qqmusic.qq.com`.
Returned audio stays HTTPS, with the existing port, redirect and credential controls.
Absolute playback URLs keep their original approved host.

When available, the lyric response includes word timing, translation and pronunciation.
Master and surround playback use each format’s media ID from the song catalog.
The alternate-version action checks a different recording for full playback.

## Development

Node.js 20.19+ and Python 3 are required. Dependencies are pinned in the lockfile.
No Android checkout is needed.

```sh
npm ci --ignore-scripts
npm test
python3 package.py
```

Edit the modules in `src/`; `index.js` is the generated, standalone
entry. The ZIP includes only manifest, bundled JavaScript, LICENSE, and NOTICE.
The entry is checked against the SDK's 256 KiB limit.

Default tests run offline with captured public metadata and synthetic account/
write responses. Protocol vectors use published MIT reference vectors and locally constructed public text.
App-login tests cover QR authorization, identity verification, legacy session
retention, logout, cancellation and stale continuations.
Audio-domain tests cover existing, regional and nested CDN hosts, plus rejected apex,
suffix lookalikes, malformed DNS labels, userinfo and port overrides.
A separate offline comparison uses the pinned MIT reference in `vendor/qmweb-sign`.
Public integration checks are explicitly enabled and send no Cookies or account writes:

```sh
npm run verify:reference
npm run test:public
```

Ordinary playlist IDs are global QQ `tid` values. Charts use read-only `chart:<id>`.
Account-local directory IDs are read from an ownership-checked response. Liked
tracks use the profile's favorites playlist ID for reading (including
`metadataOnly: true` for favorites playlist identity). Favorite writes resolve
the current account’s directory 201 and its global playlist ID. QR logins use
the Android write API. Web logins use the website API. Pagination keeps server cursors separate from
visible rows when system directories are filtered. Authenticated search uses the
website Desktop contract. Public Lite and Mobile searches share the same four-request
budget and omit account credentials.
Search suggestions use QQ Music's public SmartBox results and fall back to anonymous
track search. The new album feed uses the upstream album offset for each page.
Tracks without an album cover use the first available artist image from QQ Music.

## Sources and license

App login, playback and catalog references include [QQMusicApi](https://github.com/L-1124/QQMusicApi/tree/76c79f1438cc8d87b4d42d2bafcdef9fd8c50ec0/qqmusic_api/modules).

Primary contracts: [search](https://y.qq.com/ryqq/js/search.chunk.08cc51fcb18dcb9c18f2.js), [home](https://y.qq.com/ryqq/js/index.chunk.ace96907d7435166d469.js),
[playlist](https://y.qq.com/ryqq/js/playlist.chunk.b75ba461c24b12c4d024.js),
[playlist editing](https://y.qq.com/ryqq/js/playlist_edit.chunk.2725441057c73cad7c10.js),
[artist](https://y.qq.com/ryqq/js/singer.chunk.ff1d987fc9286d39b86c.js),
[player](https://y.qq.com/ryqq/js/player.chunk.d0a478ab3d586bf78298.js),
[transport](https://y.qq.com/ryqq/js/vendor.chunk.d8b4489cbdb338cb0470.js),
[account/library](https://y.qq.com/ryqq/js/common.chunk.5b378f933e2203b7da48.js).
The separate [partner OpenAPI](https://y.qq.com/music_developer/static/docs/OpenAPI/overview.md)
has its own application and distribution requirements.

[GPL-3.0-only](LICENSE). The qmweb-sign protocol source and noble SHA-1/AES-GCM libraries are MIT-licensed;
[NOTICE](NOTICE) contains their complete copyright and permission notices.
