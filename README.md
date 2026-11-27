# MeiloX QQ Music Source

A standalone source plugin for [MeiloX](https://github.com/NEORUAA/MeiloX).

QQ Music home recommendations, discovery categories and charts, track/playlist/
album/artist search, collection details, lyrics, and personal account/library access.
Favorites, followed artists, playlist creation/editing/deletion, and adding/removing
tracks use the website's own contracts. Playlist edits require confirmed ownership.
Reordering and cover uploads are not declared.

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

## Development

Node.js 20.19+ and Python 3 are required. Dependencies are pinned in the lockfile.
No Android checkout is needed.

```sh
npm ci --ignore-scripts
npm test
python3 package.py
```

Edit `src/adapter.js` and `src/transport.js`; `index.js` is the generated, standalone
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

Ordinary playlist IDs are global QQ `tid` values; charts use read-only `chart:<id>`.
Account-local directory IDs are read from an ownership-checked response. Liked
tracks use the profile's favorites playlist ID for reading (including
`metadataOnly: true` for favorites playlist identity) and directory 201 for
the website's favorite action. Pagination keeps server cursors separate from
visible rows when system directories are filtered. Authenticated search uses the
website Desktop contract. Its anonymous Lite fallback shares the same four-request
budget, including when QQ returns a success-shaped empty authentication gate.
Search suggestions use QQ Music's public SmartBox results and fall back to anonymous
track search. The new album feed uses the upstream album offset for each page.
Tracks without an album cover use the first available artist image from QQ Music.

The Android compatibility run also verified all four authenticated search types,
home/discovery, content details and all five personal library collections. Live
checks were read-only; account mutations remain covered by offline contract tests.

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
