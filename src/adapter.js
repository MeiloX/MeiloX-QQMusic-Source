// SPDX-License-Identifier: GPL-3.0-only
import { encodeRequest, decodeHostResponse, utf8Bytes } from './transport.js';
import { androidSession, encodeAndroidRequest, storedAndroidSession } from './android-transport.js';
import { sha1 } from '@noble/hashes/legacy.js';
import { musicLink } from './links.js';
import { createSocialFeatures } from './social-features.js';
import { recentSongsModule, recentSongs, listeningRequest } from './history.js';
import { dailyCardAndPlaylists, distinctTracks, personalHomeSections, previousRankMonth, releaseTitle } from './recommendations.js';
import { rankDates, rankModule, rankTrackRows } from './rank.js';
import { artistProfile, discoveryModules, discoveryResult, listeningReport, listeningReportPlan, radarModule, songWiki, wikiAttributes, wikiModules } from './catalog-features.js';
import { cloudPage, cloudPageSize, featurePage, podcastFromAlbum, podcastProgram, radioSections } from './library-features.js';
/* QQ Music source adapter for the web and Android client contracts. */
(function () {
  'use strict';
  const API = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
  const AUDIO_HOST_SUFFIX = '.stream.qqmusic.qq.com';
  const APP_LOGIN_TTL_MS = 5 * 60 * 1000;
  const APP_LOGIN_SDK = 'qqmusic.qrLogin';
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';

  function failure(code) { return { error: code }; }
  function manualCookie(context) {
    return String(context.config.cookie || '').trim().replace(/^Cookie:\s*/i, '');
  }
  function manualCookieTag(context) {
    return Array.from(sha1(utf8Bytes(manualCookie(context))), function (byte) { return byte.toString(16).padStart(2, '0'); }).join('');
  }
  function musicId(value) { return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value); }
  function musicToken(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 4096 && /^[\x21-\x7e]+$/.test(value) && !value.includes(';');
  }
  function appCredential(context) {
    const storage = context.storage || {};
    if (typeof storage.appSession !== 'string' || storage.manualCookieTag !== manualCookieTag(context)) return null;
    let credential;
    try { credential = JSON.parse(storage.appSession); } catch (_) { return null; }
    return object(credential) && musicId(credential.musicId) && musicToken(credential.musicKey) &&
      [1, 2, 6].includes(credential.loginType) ? credential : null;
  }
  function cookieText(context) {
    const storage = context.storage || {};
    const credential = appCredential(context);
    if (credential) {
      const id = credential.musicId;
      const key = credential.musicKey;
      return 'uin=' + id + '; qqmusic_uin=' + id + '; qqmusic_key=' + key + '; qm_keyst=' + key;
    }
    // A later manual configuration replaces the saved session it superseded.
    return typeof storage.cookie === 'string' && storage.manualCookieTag === manualCookieTag(context) ? storage.cookie : manualCookie(context);
  }
  function protocolStorage(context) {
    const result = {};
    for (const key of ['guid', 'cookie', 'manualCookieTag', 'appSession', 'androidSession']) if (typeof (context.storage || {})[key] === 'string') result[key] = context.storage[key];
    return result;
  }
  function cookieFields(context) {
    const fields = Object.create(null);
    cookieText(context).split(';').forEach(function (part) {
      const position = part.indexOf('=');
      if (position > 0) {
        const name = part.slice(0, position).trim();
        // Website getCookie() selects the first same-name cookie in header order.
        if (!Object.prototype.hasOwnProperty.call(fields, name)) fields[name] = part.slice(position + 1).trim();
      }
    });
    return fields;
  }
  function decodedCookie(value) {
    let decoded = String(value || '');
    for (let attempt = 0; attempt < 8; attempt++) {
      let next;
      try { next = decodeURIComponent(decoded); } catch (_) { return decoded; }
      if (next === decoded) return decoded;
      decoded = next;
    }
    return decoded;
  }
  function hashToken(value) {
    value = decodedCookie(value);
    let hash = 5381;
    for (let index = 0; index < value.length; index++) hash += (hash << 5) + value.charCodeAt(index);
    return hash & 0x7fffffff;
  }
  function account(context) {
    const fields = cookieFields(context);
    // The website can retain cookies from both providers after an account switch.
    const loginType = decodedCookie(fields.login_type);
    const musicKey = decodedCookie(fields.qqmusic_key || fields.qm_keyst);
    const wechatKey = musicKey.startsWith('W_X');
    const identity = function (value) { return ownerUin(decodedCookie(value).trim()); };
    const uin = identity(fields.uin);
    const qqUin = uin || identity(fields.p_uin);
    const wechatUin = identity(fields.wxuin);
    const musicUin = identity(fields.qqmusic_uin);
    const wechat = loginType === '2' || (loginType !== '1' &&
      (wechatKey || Boolean(wechatUin && (fields.wxopenid || !qqUin))));
    const selectedUin = wechat ? wechatUin || musicUin || (wechatKey ? uin : null) : qqUin || musicUin;
    return {
      uin: selectedUin || identity(context.config.uin) || '0',
      present: cookieText(context).length > 0,
      hasKey: Boolean(fields.qqmusic_key || fields.qm_keyst || fields.p_lskey || fields.p_skey || fields.skey),
      csrf: hashToken(fields.skey || fields.qqmusic_key),
      csrfNew: hashToken(fields.qqmusic_key || fields.p_skey || fields.skey || fields.p_lskey || fields.lskey)
    };
  }
  function guid(context) {
    return /^\d{8,16}$/.test(context.storage.guid || '') ? context.storage.guid : String(Math.floor(1000000000 + Math.random() * 8999999999));
  }
  function webComm(context) {
    const login = account(context);
    return {
      cv: 4747474, ct: 24, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8', notice: 0,
      platform: 'yqq.json', needNewCode: 1, uin: login.uin.length < 14 ? Number(login.uin) : login.uin,
      g_tk: login.csrf, g_tk_new_20200303: login.csrfNew
    };
  }
  function commBody(context, lite) {
    return { comm: lite ? { ct: 11, cv: '1003006', v: '1003006', os_ver: '15', phonetype: '24122RKC7C', tmeAppID: 'qqmusiclight', nettype: 'NETWORK_WIFI', udid: '0' } : webComm(context) };
  }
  function send(body, state, context, lite) {
    if (state.error) return failure(state.error);
    const cookie = cookieText(context);
    if (/[\r\n\u0000]/.test(cookie)) return failure('INVALID_RESPONSE');
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json', Referer: 'https://y.qq.com/', 'User-Agent': UA };
    if (cookie && !lite) headers.Cookie = cookie;
    state.guid = state.guid || guid(context);
    if (context.readOnlyStorage) state.readOnlyStorage = true;
    state.protocolStorage = state.protocolStorage || protocolStorage(context);
    state.ag1 = !lite;
    const plain = { url: API, method: 'POST', headers: headers, body: JSON.stringify(body) };
    const outgoing = lite ? plain : encodeRequest(plain, context);
    return outgoing.error ? outgoing : { request: outgoing, state: state };
  }
  function request(key, module, method, param, state, context, lite) {
    const body = commBody(context, lite);
    body[key] = { module: module, method: method, param: param };
    state.key = key;
    return send(body, state, context, lite);
  }
  function requestAndroid(module, method, param, state, context, credential, commOverrides) {
    if (state.error) return failure(state.error);
    state.key = 'req_0';
    state.ag1 = false;
    state.guid = state.guid || guid(context);
    if (context.readOnlyStorage) state.readOnlyStorage = true;
    state.protocolStorage = state.protocolStorage || protocolStorage(context);
    const session = state.androidSession || storedAndroidSession(state.protocolStorage.androidSession, context.device);
    if (session) {
      state.androidSession = session;
      return { request: encodeAndroidRequest(module, method, param, context.device, session, credential, commOverrides), state };
    }
    state.androidPending = { module, method, param, credential, commOverrides };
    return { request: encodeAndroidRequest('music.getSession.session', 'GetSession', { uid: '', vkey: 0, caller: 2 }, context.device), state };
  }
  function mid(value) { return typeof value === 'string' && /^[A-Za-z0-9]{1,80}$/.test(value); }
  function detail(trackId, stage, context, state) {
    if (!mid(trackId)) return failure('NOT_FOUND');
    return request('detail', 'music.pf_song_detail_svr', 'get_song_detail_yqq', { song_mid: trackId },
      Object.assign({}, state, { stage: stage, trackId: trackId }), context, false);
  }
  function text(value) {
    return String(value || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  }
  function track(song, context) {
    if (!song || !mid(song.mid) || !(song.title || song.name)) return null;
    const album = song.album || {};
    const albumMid = String(album.mid || '');
    const albumPhotoMid = typeof album.pmid === 'string' && /^[A-Za-z0-9]{14}(?:_\d+)?$/.test(album.pmid) ? album.pmid : '';
    const singers = Array.isArray(song.singer) ? song.singer.filter(object) : [];
    const albumArtwork = photo('T002', albumPhotoMid) || (mid(albumMid) ? photo('T002', albumMid) : '');
    const singerWithPhoto = !albumArtwork && singers.find(function (singer) { return mid(singer.mid) && singer.mid.length === 14; });
    const result = {
      trackId: song.mid,
      title: text(song.title || song.name),
      artists: singers.map(function (singer) { return text(singer.name || singer.title); }).filter(Boolean),
      album: text(album.title || album.name),
      durationMs: Math.max(0, Number(song.interval) || 0) * 1000,
      artworkUrl: albumArtwork || photo('T001', singerWithPhoto?.mid),
      version: text(song.subtitle),
      explicit: song.explicit === true
    };
    if (Number((context || {}).apiVersion) >= 2) {
      result.artists = singers.map(function (value) { const artist = { name: text(value.name || value.title) }; if (mid(value.mid)) artist.artistId = value.mid; return artist; }).filter(function (value) { return value.name; });
      result.album = { title: text(album.title || album.name) };
      if (mid(albumMid)) result.album.albumId = albumMid;
    }
    return result;
  }
  function finish(result, state) {
    if (state.readOnlyStorage) return { result };
    const storage = Object.assign({}, state.protocolStorage);
    if (state.guid) storage.guid = state.guid;
    return { result: result, storage: storage };
  }
  function authError(context) { return failure(account(context).present ? 'AUTH_EXPIRED' : 'AUTH_REQUIRED'); }
  function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function statusCode(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
    if (typeof value === 'string' && (value === '0' || /^-?[1-9]\d*$/.test(value)) && Number.isSafeInteger(Number(value))) return Number(value);
    return null;
  }
  function statusError(code, context) {
    if (code === null) return failure('INVALID_RESPONSE');
    if ([1000, 1004, 101010, 104009, 104400, 104401, 80030, 80050].indexOf(code) >= 0) return authError(context);
    return code === 0 ? null : failure(code === 404 ? 'NOT_FOUND' : 'UNAVAILABLE');
  }
  function readResponse(response, key, context, allowEmpty, ag1) {
    if (response.status === 401 || response.status === 403) return authError(context);
    if (response.status !== 200) return failure('NETWORK');
    const decoded = ag1 ? decodeHostResponse(response) : response;
    if (decoded.error) return decoded;
    let payload;
    try { payload = JSON.parse(decoded.body); } catch (_) { return failure('INVALID_RESPONSE'); }
    if (!object(payload)) return failure('INVALID_RESPONSE');
    const topCode = statusCode(payload.code);
    if (key === '@cgi' && topCode === -1 && statusCode(payload.subcode) === -2) return authError(context);
    const topError = statusError(topCode, context); if (topError) return topError;
    if (key === '@batch') return payload;
    const entry = key === '@cgi' ? payload : payload[key];
    if (!object(entry)) return failure('INVALID_RESPONSE');
    const childError = statusError(statusCode(entry.code), context); if (childError) return childError;
    if (entry.data === undefined && allowEmpty) return {};
    return object(entry.data) ? entry.data : failure('INVALID_RESPONSE');
  }
  function sessionTag(context) {
    return Array.from(sha1(utf8Bytes(JSON.stringify([account(context).uin, cookieText(context), appCredential(context)?.loginType || 0, String(context.config.uin || '')]))),
      function (byte) { return byte.toString(16).padStart(2, '0'); }).join('');
  }
  function positiveId(value) {
    if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
    return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value)) ? value : null;
  }
  function ownerUin(value) {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    let result = String(value).replace(/^o/, '');
    if (result.length < 14) result = result.replace(/^0+(?=\d)/, '');
    return /^\d+$/.test(result) && result !== '0' ? result : null;
  }
  function validNickname(value) {
    // QQ allows nicknames made entirely of Unicode spaces.
    return typeof value === 'string' && !value.includes('\u0000') && /[^\x09-\x0d\x20]/.test(value);
  }
  function profileOwner(data, context, state) {
    const creator = data.creator;
    // Only the fixed userid=0/ct=20 endpoint may establish the authenticated
    // encrypted identity. QQ may redact its numeric uin to 0 on this response.
    if (!state.selfProfile || state.sessionTag !== sessionTag(context) || !object(creator) ||
        typeof creator.encrypt_uin !== 'string' || !creator.encrypt_uin || creator.encrypt_uin.length > 256 ||
        /[\s\u0000-\u001f\u007f]/.test(creator.encrypt_uin)) return null;
    const redacted = creator.uin === undefined || creator.uin === 0 || creator.uin === '0';
    if (!redacted && ownerUin(creator.uin) !== account(context).uin) return null;
    return { uin: account(context).uin, encryptedUin: creator.encrypt_uin };
  }
  function ownerFieldsMatch(value, owner) {
    for (const field of ['uin', 'hostuin', 'host_uin', 'creator_uin']) {
      if (value[field] !== undefined && value[field] !== null && value[field] !== '' && String(value[field]) !== '0' && ownerUin(value[field]) !== owner.uin) return false;
    }
    if (value.encrypt_uin !== undefined && value.encrypt_uin !== '' && value.encrypt_uin !== owner.encryptedUin) return false;
    for (const field of ['creator', 'creator_info']) if (object(value[field]) && !ownerFieldsMatch(value[field], owner)) return false;
    return true;
  }
  function ownerListMatches(data, owner) {
    return object(owner) && data.encrypt_uin === owner.encryptedUin && ownerFieldsMatch(data, owner) && Array.isArray(data.disslist);
  }
  function directoryProof(data, owner, pageOffset) {
    if (!ownerListMatches(data, owner)) return null;
    const total = statusCode(data.totoal ?? data.total);
    if (total === null || (pageOffset === undefined ? total !== data.disslist.length : total < pageOffset + data.disslist.length)) return null;
    return directoryIndex(data.disslist, owner);
  }
  function directoryIndex(rows, owner) {
    const byId = Object.create(null), allIds = new Set(), directories = new Set();
    for (const row of rows) {
      if (!object(row) || !ownerFieldsMatch(row, owner)) return null;
      const directory = positiveId(row.dirid ?? row.dirId), id = positiveId(row.tid);
      if (!directory || directories.has(directory) || row.dirId != null && positiveId(row.dirId) !== directory) return null;
      directories.add(directory);
      if ((directory === '205' || directory === '206') && (row.tid == null || row.tid === '' || statusCode(row.tid) === 0)) continue;
      if (!id || allIds.has(id)) return null;
      allIds.add(id);
      if (editableDirectory(directory)) byId[id] = { dirId: Number(directory) };
    }
    return byId;
  }
  function ownerList(state, context) {
    return cgi('/rsc/fcgi-bin/fcg_user_created_diss', { hostuin: state.owner.uin, sin: 0, size: 1000 },
      Object.assign({}, state, { stage: 'owner-list' }), context);
  }
  function playlistReads(operation, playlistId, params) {
    if (operation === 'playlist.addTracks' || operation === 'playlist.removeTracks') {
      return { tracks: moduleCall('music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo', trackInfoParams(params.trackIds)) };
    }
    if (operation === 'playlist.update') return { playlist: playlistDetail(playlistId, 0, 1) };
    const pages = {};
    if (operation === 'playlist.reorderTracks') {
      for (let offset = 0; offset < params.trackIds.length; offset += 100) {
        pages['order' + offset] = moduleCall('music.srfDissInfo.DissInfo', 'CgiGetDiss', {
          disstid: Number(playlistId), dirid: 0, song_begin: offset, song_num: Math.min(100, params.trackIds.length - offset),
          tag: 1, orderlist: 1
        });
      }
    }
    return pages;
  }
  function completeOwnerProof(data, owner, partial) {
    const rows = data.v_playlist;
    if (!ownerFieldsMatch(data, owner) || data.retCode !== undefined && statusCode(data.retCode) !== 0 ||
        data.code !== undefined && statusCode(data.code) !== 0 ||
        data.bFinish !== true || !Array.isArray(rows) || statusCode(data.total) !== rows.length ||
        !rows.every(row => object(row) && ownerUin(row.uin) === owner.uin && !row.invalid)) return null;
    const index = directoryIndex(rows, owner);
    return index && Object.keys(partial).every(id => index[id]?.dirId === partial[id].dirId) ? index : null;
  }
  function beginOwnerProof(state, context) {
    return profile(Object.assign({}, state, { stage: 'owner-profile', sessionTag: sessionTag(context) }), context);
  }
  function confirmedMutation(data, schema) {
    if (schema !== 'code-only' && schema !== 'zero-result') return failure('INVALID_RESPONSE');
    if (Object.keys(data).some(function (key) { return key !== 'result'; })) return failure('INVALID_RESPONSE');
    if (data.result === undefined) return schema === 'code-only' ? null : failure('INVALID_RESPONSE');
    const code = statusCode(data.result);
    return code === null ? failure('INVALID_RESPONSE') : code === 0 ? null : failure('UNAVAILABLE');
  }
  function writeError(data, context) {
    for (const code of [data.retCode, data.code, data.result?.retCode, data.result?.code]) {
      if (code === undefined) continue;
      const error = statusError(statusCode(code), context);
      if (error) return error;
    }
    return null;
  }
  function collectionReceipt(data, state) {
    const failures = state.type === 'album' ? ['v_failedAlbumId', 'v_failedAlbumMid'] :
      state.type === 'playlist' ? ['v_failedPlaylistId'] : [];
    if (!failures.some(key => Object.hasOwn(data, key))) return confirmedMutation(data, state.mutationSchema);
    for (const key of failures) {
      if (!Object.hasOwn(data, key)) continue;
      if (!Array.isArray(data[key])) return failure('INVALID_RESPONSE');
      if (data[key].length) return failure('UNAVAILABLE');
    }
    return confirmedMutation({ result: data.result }, 'zero-result');
  }
  function playlistReceipt(data, state) {
    if (data.retCode === undefined) return confirmedMutation(data, state.mutationSchema);
    const result = data.result;
    if (result === undefined) return state.mutationSchema === 'zero-result' ? failure('INVALID_RESPONSE') : null;
    if (!object(result)) return confirmedMutation({ result }, state.mutationSchema);
    const noChange = statusCode(result.dirId) === 0 && statusCode(result.tid) === 0;
    if (state.addedSongs && result.songlist !== undefined && !Array.isArray(result.songlist)) return failure('INVALID_RESPONSE');
    if (state.addedSongs && (noChange || result.songlist?.length)) {
      if (!Array.isArray(result.songlist) || result.songlist.length !== state.addedSongs.length) return failure('INVALID_RESPONSE');
      const remaining = new Map(state.addedSongs.map(song => [song.songId, song.songType]));
      for (const row of result.songlist) {
        const id = statusCode(row?.songId);
        if (!remaining.has(id) || remaining.get(id) !== statusCode(row?.songType)) return failure('INVALID_RESPONSE');
        remaining.delete(id);
      }
      if (noChange) return null;
    }
    if (positiveId(result.dirId) !== String(state.dirId) || positiveId(result.tid) !== state.playlistId) return failure('INVALID_RESPONSE');
    return null;
  }
  function songPair(song) {
    const id = positiveId(song?.id), type = statusCode(song?.type);
    if (!id || !mid(song.mid) || type === null || type < 0) return null;
    return { songId: Number(id), songType: type === 0 || type === 1 ? 0 : [5, 111, 112, 113].includes(type) ? type : 1 };
  }
  function trackInfoParams(ids) {
    return { ctx: 0, client: 1, mids: ids, types: ids.map(() => 0), modify_stamp: ids.map(() => 0) };
  }
  function writeSongs(state, context, rows, add) {
    if (!Array.isArray(rows)) return failure('INVALID_RESPONSE');
    const pairs = new Map(), requested = new Set(state.trackIds);
    for (const row of rows) {
      const pair = songPair(row);
      if (!pair || pairs.has(row.mid) || !requested.has(row.mid)) return failure('INVALID_RESPONSE');
      pairs.set(row.mid, pair);
    }
    if (pairs.size !== requested.size) return failure('NOT_FOUND');
    const songs = state.trackIds.map(id => pairs.get(id));
    const module = 'music.musicasset.PlaylistDetailWrite', method = add ? 'AddSonglist' : 'DelSonglist';
    const params = { dirId: state.dirId, tid: Number(state.playlistId), bFmtUtf8: true, v_songInfo: songs };
    const receipt = { stage: 'mutation', allowEmpty: true, mutationSchema: 'code-only', guid: state.guid, sessionTag: state.sessionTag,
      dirId: state.dirId, playlistId: state.playlistId, verifyTrackId: state.dirId === 201 ? state.trackIds[0] : undefined,
      addedSongs: add ? songs : undefined, expectedLiked: add };
    const credential = state.dirId === 201 && appCredential(context);
    if (credential) return requestAndroid(module, method, params, receipt, context, credential);
    return request('mutation', module, method, params, receipt, context, false);
  }
  // The host accepts at most 256 KiB for the whole lyrics response, including JSON escaping.
  function lyricFrame(text, translation, words, romanization, state) {
    const limit = 256 * 1024;
    if (text.length > limit) return failure('INVALID_RESPONSE');
    const frame = { result: { text } };
    let available = limit - utf8Bytes(JSON.stringify(frame)).length;
    if (available < 0) return failure('INVALID_RESPONSE');
    function append(target, key, value) {
      if (!value || (typeof value === 'string' && value.length > available)) return;
      // The enclosing braces are replaced by a comma when adding the field.
      const fieldSize = utf8Bytes(JSON.stringify({ [key]: value })).length - 1;
      if (fieldSize <= available) {
        target[key] = value;
        available -= fieldSize;
      }
    }
    append(frame.result, 'translation', translation);
    append(frame.result, 'encodedQrc', words);
    if (encodedLyric(romanization)) append(frame.result, 'encodedRomanization', romanization);
    else append(frame.result, 'romanization', decodeBase64(romanization));
    append(frame, 'storage', finish(null, state).storage);
    return frame;
  }
  function encodedLyric(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 262144 && value.length % 16 === 0 && /^[0-9a-f]+$/i.test(value);
  }
  function decodeBase64(value) {
    if (!value) return '';
    if (value[0] === '[' || value[0] === '<') return value;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let bits = 0, count = 0, escaped = '';
    const input = String(value).replace(/\s/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input)) return '';
    for (let index = 0; index < input.length && input[index] !== '='; index++) {
      bits = (bits << 6) | alphabet.indexOf(input[index]);
      count += 6;
      if (count >= 8) {
        count -= 8;
        escaped += '%' + ((bits >> count) & 255).toString(16).padStart(2, '0');
      }
    }
    try { return decodeURIComponent(escaped); } catch (_) { return ''; }
  }
  function approvedAudioUrl(value) {
    const authority = /^https?:\/\/([^/?#]+)(?:\/|$)/i.exec(value);
    if (!authority) return false;
    const host = authority[1].toLowerCase();
    return host.length <= 253 && host.endsWith(AUDIO_HOST_SUFFIX) &&
      host.split('.').every(function (label) { return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label); });
  }
  const AUDIO_FORMATS = {
    standard: { prefix: 'M500', extension: '.mp3', mimeType: 'audio/mpeg', sizeKey: 'size_128mp3' },
    exhigh: { prefix: 'M800', extension: '.mp3', mimeType: 'audio/mpeg', sizeKey: 'size_320mp3' },
    lossless: { prefix: 'F000', extension: '.flac', mimeType: 'audio/flac', sizeKey: 'size_flac' },
    hires: { prefix: 'RS01', extension: '.flac', mimeType: 'audio/flac', sizeKey: 'size_hires' },
    jyeffect: { prefix: 'Q000', extension: '.flac', mimeType: 'audio/flac', sizeKey: 'size_new', sizeIndex: 1, variant: 4, requiresSize: true },
    sky: { prefix: 'Q001', extension: '.flac', mimeType: 'audio/flac', sizeKey: 'size_new', sizeIndex: 2, variant: 4, requiresSize: true },
    jymaster: { prefix: 'AI00', extension: '.flac', mimeType: 'audio/flac', sizeKey: 'size_new', sizeIndex: 0, variant: 3, requiresSize: true },
    dolby: { prefix: 'D004', extension: '.mp4', mimeType: 'audio/mp4', sizeKey: 'size_dolby', requiresSize: true }
  };
  const SKY_71 = { prefix: 'Q003', extension: '.ogg', mimeType: 'audio/ogg', sizeKey: 'size_new', sizeIndex: 6, variant: 24, requiresSize: true };
  function playbackFormat(quality, file) {
    const format = AUDIO_FORMATS[quality];
    return quality === 'sky' && !(audioSize(file, format) > 0) && audioSize(file, SKY_71) > 0 ? SKY_71 : format;
  }
  const STANDARD_AAC = [{ prefix: 'C400', sizeKey: 'size_96aac' }, { prefix: 'C200', sizeKey: 'size_48aac' }];
  function audioSize(file, format) {
    const value = file[format.sizeKey];
    return statusCode(format.sizeIndex === undefined ? value : value?.[format.sizeIndex]);
  }
  function matchesFormat(filename, format) {
    return filename.length > 4 + format.extension.length && filename.slice(0, 4).toUpperCase() === format.prefix && filename.toLowerCase().endsWith(format.extension);
  }
  function trialFilename(filename) {
    return /^O802.*\.ogg$/i.test(filename) || /^RS\d\d/i.test(filename) && !matchesFormat(filename, AUDIO_FORMATS.hires);
  }
  function playbackCatalog(trackId, stage, context, state) {
    if (!mid(trackId)) return failure('NOT_FOUND');
    const param = trackInfoParams([trackId]);
    const next = Object.assign({}, state, { stage, trackId, playbackCatalog: true });
    const credential = appCredential(context);
    if (credential) {
      next.appPlayback = true;
      return requestAndroid('music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo', param, next, context, credential);
    }
    // The Web catalog hides Hi-Res sizes. The public Lite catalog preserves them.
    return request('track', 'music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo', param, next, context, true);
  }
  function playbackCatalogFallback(state, context) {
    return detail(state.trackId, state.stage, context, Object.assign({}, state, { playbackCatalog: false }));
  }
  function playbackQualities(file, catalog) {
    return Object.keys(AUDIO_FORMATS).filter(function (quality) {
      const format = playbackFormat(quality, file), available = audioSize(file, format);
      if (format.requiresSize) return available > 0;
      return available === null || available > 0 || !catalog && quality === 'hires' ||
        quality === 'standard' && STANDARD_AAC.some(function (format) { return statusCode(file[format.sizeKey]) > 0; });
    });
  }
  function playbackRequest(song, state, context) {
    const denied = requireAuth(context); if (denied) return denied;
    const file = object(song.file) ? song.file : {};
    const next = Object.assign({}, state, { stage: 'playback', file, playbackCatalog: false });
    const format = playbackFormat(state.quality, file);
    if (format.requiresSize && !(audioSize(file, format) > 0)) return failure('UNAVAILABLE');
    const variant = format.variant != null && Array.isArray(song.vs) ? song.vs[format.variant] : null;
    const mediaMid = mid(variant) ? variant : mid(file.media_mid) ? file.media_mid : song.mid + song.mid;
    if (mid(variant)) next.file = { ...file, media_mid: variant };
    if (state.appPlayback) {
      const credential = appCredential(context);
      if (!credential) return authError(context);
      const aac = state.quality === 'standard' && audioSize(file, format) === 0 &&
        STANDARD_AAC.find(candidate => audioSize(file, candidate) > 0);
      if (!aac && audioSize(file, format) === 0) return failure('UNAVAILABLE');
      next.requestedFilename = aac ? aac.prefix + mediaMid + '.m4a' : format.prefix + mediaMid + format.extension;
      return requestAndroid('music.vkey.GetVkey', 'UrlGetVkey', {
        uin: credential.musicId, filename: [next.requestedFilename], guid: state.guid,
        songmid: [song.mid], songtype: [Number(song.type) || 0], ctx: 0
      }, next, context, credential);
    }
    // Lite returns type 1 for tracks queried with Web song type 0.
    const songType = state.playbackCatalog ? 0 : Number(song.type) || 0;
    const param = { guid: state.guid, songmid: [song.mid], songtype: [songType],
      uin: account(context).uin, loginflag: 1, platform: '20', xcdn: 1 };
    const exact = state.quality !== 'standard';
    if (exact) {
      if (state.playbackCatalog && audioSize(file, format) === 0) return failure('UNAVAILABLE');
      param.filename = [format.prefix + mediaMid + format.extension];
    }
    return request('playback', exact ? 'music.vkey.GetVkey' : 'music.vkey.GetEVkey', exact ? 'UrlGetVkey' : 'GetUrl', param,
      next, context, false);
  }
  function alternateVersions(trackId, context) {
    const denied = requireAuth(context); if (denied) return denied;
    if (!mid(trackId)) return failure('NOT_FOUND');
    return batch({
      origin: moduleCall('music.pf_song_detail_svr', 'get_song_detail_yqq', { song_mid: trackId }),
      versions: moduleCall('music.musichallSong.OtherVersionServer', 'GetOtherVersionSongs', { songmid: trackId })
    }, { stage: 'alternate-list', trackId, sessionTag: sessionTag(context) }, context, false);
  }

  function checkAlternateVersions(data, state, context) {
    const origin = node(data, 'origin', context), versions = node(data, 'versions', context);
    if (origin.error || versions.error) return origin.error ? origin : versions;
    const original = origin.track_info;
    if (original?.mid !== state.trackId) return failure('NOT_FOUND');
    const list = versions.versionList ?? [];
    if (!Array.isArray(list)) return failure('INVALID_RESPONSE');
    const credential = appCredential(context);
    const tracks = [], media = [], types = [], seen = new Set();
    for (const row of [original, ...list]) {
      const entry = track(row, context);
      if (!entry || seen.has(entry.trackId)) continue;
      const file = mid(row.file?.media_mid) ? row.file.media_mid : row.mid + row.mid;
      seen.add(entry.trackId);
      tracks.push(entry);
      media.push(file);
      types.push(Number(row.type) || 0);
      if (tracks.length === 4) break;
    }
    if (tracks[0]?.trackId !== state.trackId) return failure('INVALID_RESPONSE');
    if (tracks.length === 1) return { result: null };
    const next = { ...state, stage: 'alternate-keys', tracks, media, appPlayback: Boolean(credential) };
    const param = { guid: state.guid, uin: account(context).uin, songmid: tracks.map(row => row.trackId), songtype: types };
    if (credential) return requestAndroid('music.vkey.GetVkey', 'UrlGetVkey', {
      ...param, filename: media.map(value => 'M500' + value + '.mp3'), ctx: 0
    }, next, context, credential);
    return request('keys', 'music.vkey.GetEVkey', 'GetUrl', { ...param, loginflag: 1, platform: '20', xcdn: 1 }, next, context, false);
  }

  function playableAlternate(data, state, context) {
    if (data.retcode !== undefined) { const error = statusError(statusCode(data.retcode), context); if (error) return error; }
    if (!Array.isArray(data.midurlinfo)) return failure('INVALID_RESPONSE');
    const origin = data.midurlinfo.find(row => row?.songmid === state.trackId);
    if (!origin) return failure('INVALID_RESPONSE');
    const status = statusCode(origin.result);
    if (status !== null && status !== 0 && status !== 104003) return statusError(status, context);
    const isPreview = trialFilename(String(origin.filename || '')) || trialFilename(String(origin.purl || '').split(/[?#]/)[0].split('/').pop()) ||
      Boolean(statusCode(origin.is_trial) || statusCode(origin.isTry) || origin.is_trial === true || origin.isTry === true);
    if (!(status === 104003 && !origin.purl || isPreview)) return { result: null };
    for (let i = 1; i < state.tracks.length; i++) {
      const entry = state.tracks[i], media = state.media[i];
      const row = data.midurlinfo.find(value => value?.songmid === entry.trackId);
      if (!row || row.ekey || !row.purl) continue;
      if (row.result != null && statusCode(row.result) !== 0) {
        const error = statusError(statusCode(row.result), context);
        if (error?.error === 'AUTH_EXPIRED' || error?.error === 'AUTH_REQUIRED') return error;
        continue;
      }
      const filename = String(row.purl).split(/[?#]/)[0].split('/').pop();
      if (filename !== 'M500' + media + '.mp3' && (state.appPlayback || !STANDARD_AAC.some(format => filename === format.prefix + media + '.m4a'))) continue;
      const checked = resource(data, { ...state, trackId: entry.trackId, quality: 'standard', file: { media_mid: media }, alternate: entry }, context);
      if (checked.request) return checked;
      if (checked.result) return { result: entry };
    }
    return { result: null };
  }

  function resource(data, state, context) {
    if (data.retcode !== undefined) { const error = statusError(statusCode(data.retcode), context); if (error) return error; }
    if (data.midurlinfo === undefined) return failure('UNAVAILABLE');
    if (!Array.isArray(data.midurlinfo)) return failure('INVALID_RESPONSE');
    const item = data.midurlinfo.find(function (entry) { return object(entry) && entry.songmid === state.trackId; });
    if (!item) return failure('UNAVAILABLE');
    if (item.result !== undefined) { const error = statusError(statusCode(item.result), context); if (error) return error; }
    if (!item.purl || (state.appPlayback || state.quality !== 'standard') && item.ekey) return failure('UNAVAILABLE');
    if (typeof item.purl !== 'string' || item.filename != null && typeof item.filename !== 'string') return failure('INVALID_RESPONSE');
    const actualFilename = decodedCookie(item.purl.split(/[?#]/)[0].split('/').pop());
    const filename = item.filename || actualFilename;
    // A trial segment must never replace a full recording in automatic fallback.
    const isTrial = item.is_trial && item.is_trial !== '0' || item.isTry && item.isTry !== '0';
    if (trialFilename(filename) || trialFilename(actualFilename) || isTrial) return failure('UNAVAILABLE');
    if (!/^[A-Za-z0-9_.-]+$/.test(actualFilename) || filename !== actualFilename) return failure('INVALID_RESPONSE');
    const quality = Object.keys(AUDIO_FORMATS).find(function (level) { return matchesFormat(filename, playbackFormat(level, state.file)); });
    const aac = filename.toLowerCase().endsWith('.m4a') && STANDARD_AAC.find(format => filename.slice(0, 4).toUpperCase() === format.prefix);
    if (!quality && !aac) return failure('INVALID_RESPONSE');
    if ((quality || 'standard') !== state.quality) return failure('UNAVAILABLE');
    if (state.requestedFilename && filename !== state.requestedFilename) return failure('INVALID_RESPONSE');
    let uri = item.purl;
    if (/^https?:\/\//i.test(uri)) {
      if (!approvedAudioUrl(uri)) return failure('UNSUPPORTED');
      uri = uri.replace(/^http:/i, 'https:');
    } else {
      if (/^(?:\/\/|[a-z]+:)/i.test(uri)) return failure('INVALID_RESPONSE');
      const supplied = [].concat(data.thirdip || [], data.sip || []).filter(function (base) { return typeof base === 'string'; });
      const allowed = supplied.find(approvedAudioUrl);
      if (!allowed && state.appPlayback) {
        if (state.stage === 'playback-cdn') return failure('UNSUPPORTED');
        const known = { expiration: data.expiration, midurlinfo: [item] };
        return requestAndroid('music.audioCdnDispatch.cdnDispatch', 'GetCdnDispatch', { guid: state.guid, uid: '0', use_new_domain: 1, use_ipv6: 1 },
          Object.assign({}, state, { stage: 'playback-cdn', playbackData: known }), context, null);
      }
      if (supplied.length && !allowed) return failure('UNSUPPORTED');
      const base = allowed ? allowed.replace(/^http:/i, 'https:').replace(/\/$/, '') : 'https://ws6.stream.qqmusic.qq.com';
      uri = base + '/' + uri.replace(/^\//, '');
    }
    const seconds = statusCode(data.expiration);
    const mediaMid = String(state.file.media_mid || '');
    const format = aac && state.requestedFilename ? aac : playbackFormat(quality, state.file);
    const sourceSize = format && mid(mediaMid) && filename.slice(4, filename.lastIndexOf('.')) === mediaMid ? audioSize(state.file, format) : 0;
    const resource = {
      uri: uri, quality: state.quality, mimeType: aac ? 'audio/mp4' : format.mimeType,
      headers: { Referer: 'https://y.qq.com/', 'User-Agent': UA },
      expiresAtMs: Date.now() + (seconds > 0 ? Math.max(1, seconds - 30) : 120) * 1000,
      contentId: filename + ':' + (sourceSize > 0 ? sourceSize : ''), cachePolicy: 'NO_STORE'
    };
    if (sourceSize > 0) resource.contentLength = sourceSize;
    return finish(resource, state);
  }

  const IMAGE_HOSTS = ['y.gtimg.cn', 'music-file.y.qq.com', 'p.qpic.cn', 'qpic.y.qq.com', 'pic6.y.qq.com', 'thirdqq.qlogo.cn', 'q.qlogo.cn'];
  const EDIT_ACTIONS = ['update', 'delete', 'addTracks', 'removeTracks', 'reorderTracks'];
  function editableDirectory(value) { const id = positiveId(value); return id !== null && Number(id) <= 2147483647 && !(Number(id) >= 201 && Number(id) <= 209); }
  function image(value) {
    const url = String(value || '').replace(/^\/\//, 'https://').replace(/^http:/i, 'https:');
    const match = /^https:\/\/([^/?#]+)(?:[/?#]|$)/i.exec(url);
    return match && IMAGE_HOSTS.indexOf(match[1].toLowerCase()) >= 0 ? url : '';
  }
  function photo(kind, id) {
    return /^[A-Za-z0-9_]{1,100}$/.test(id || '') ? 'https://y.gtimg.cn/music/photo_new/' + kind + 'R300x300M000' + id + '.jpg' : '';
  }
  function page(params) {
    const hasCursor = params.cursor !== undefined && params.cursor !== null;
    if (hasCursor && (typeof params.cursor !== 'string' || !/^\d{1,16}$/.test(params.cursor))) return failure('INVALID_RESPONSE');
    const offset = hasCursor ? Number(params.cursor) : Math.max(0, Math.floor(Number(params.offset) || 0));
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483647) return failure('INVALID_RESPONSE');
    return { offset: offset, limit: Math.max(1, Math.min(30, Math.floor(Number(params.limit) || 20))) };
  }
  function paged(items, state, total, more, consumed) {
    const count = consumed === undefined ? items.length : consumed;
    const hasMore = count > 0 && (typeof more === 'boolean' ? more : Number.isFinite(Number(total)) ? state.offset + count < Number(total) : count === state.limit);
    const result = { items: items, hasMore: hasMore };
    if (hasMore) result.nextCursor = String(state.offset + count);
    return finish(result, state);
  }
  function item(type, value) { const result = { type: type }; result[type] = value; return result; }
  function playlistPlayCount(value) {
    const raw = value.access_num ?? value.listennum ?? value.listen_num;
    if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^\d+$/.test(raw))) return null;
    const count = Number(raw);
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  }
  function playlistArtwork(value) {
    const cover = value.cover;
    for (const candidate of [value.picurl, value.bigpicUrl, value.picUrl, value.picurl2, cover?.default_url,
      cover?.medium_url, cover, value.coverUrl, value.cover_url_medium, value.cover_url_small, value.diss_cover,
      value.imgurl, value.logo, value.pic, value.albumPicUrl, value.albumPic]) {
      if (typeof candidate !== 'string') continue;
      const artwork = image(candidate.trim());
      if (artwork) return artwork;
    }
    return '';
  }
  function profileFavorite(data) {
    const row = Array.isArray(data.mymusic) && data.mymusic.find(value => Number(value?.type) === 1);
    const id = positiveId(row?.id);
    return id ? { id, title: text(row.title), artworkUrl: playlistArtwork(row) } : null;
  }
  function playlist(value, own) {
    if (!value) return null;
    const id = String(value.tid || value.id || value.dissid || '');
    const title = text(value.title || value.dissname || value.diss_name || value.dirName || value.name);
    if (!/^\d{1,16}$/.test(id) || !title) return null;
    const result = {
      playlistId: id, title: title,
      artworkUrl: playlistArtwork(value),
      creatorName: text(value.host_nick || value.nickname || (value.creator || value.creator_info || {}).nick || (value.creator || {}).name),
      description: text(value.desc || value.description)
    };
    const count = value.songnum === undefined ? value.song_cnt === undefined ? value.song_num : value.song_cnt : value.songnum;
    if (Number.isFinite(Number(count)) && Number(count) >= 0) result.trackCount = Number(count);
    const playCount = playlistPlayCount(value);
    if (playCount !== null) result.playCount = playCount;
    if (own === true && editableDirectory(value.dirid || value.dirId)) result.editableActions = EDIT_ACTIONS.slice();
    return result;
  }
  function chart(value) {
    if (!value || !(Number(value.topId) > 0) || !value.title) return null;
    return { playlistId: 'chart:' + value.topId, title: text(value.title), artworkUrl: image(value.musichallPicUrl || value.frontPicUrl), trackCount: Math.max(0, Number(value.totalNum) || 0), description: text(value.intro) };
  }
  function album(value) {
    if (!value) return null;
    const id = String(value.albumMid || value.albummid || value.albumMID || value.mid || '');
    const title = text(value.albumName || value.albumname || value.album_name || value.name || value.title);
    if (!mid(id) || !title) return null;
    const singers = value.singers || value.singer_list || value.vec_singer || value.singer || value.singerName || value.singername || [];
    const artists = Array.isArray(singers) ? singers.map(function (singer) {
      const result = { name: text(singer.name || singer.title || singer.singerName) };
      if (mid(String(singer.mid || singer.singerMID || ''))) result.artistId = String(singer.mid || singer.singerMID);
      return result;
    }).filter(function (artist) { return artist.name; }) : String(singers).split('/').filter(Boolean).map(function (name) { return { name: text(name) }; });
    const result = { albumId: id, title: title, artists: artists, artworkUrl: image(value.pic || value.albumPic || value.imgurl || value.logo) || photo('T002', value.pmid || (value.photo || {}).pic_mid || id), description: text(value.desc || (value.ex || {}).desc) };
    const count = albumTrackCount(value);
    if (count !== null) result.trackCount = count;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value.publishDate)) {
      const date = Date.parse(value.publishDate + 'T00:00:00Z');
      if (Number.isFinite(date) && date >= 0 && new Date(date).toISOString().slice(0, 10) === value.publishDate) result.publishedAtMs = date;
    }
    return result;
  }
  function albumTrackCount(value) {
    for (const key of ['totalNum', 'song_num']) {
      const count = statusCode(value[key]);
      if (count !== null && count >= 0 && count <= 2147483647) return count;
    }
    return null;
  }
  function artist(value) {
    if (!value) return null;
    const basic = value.basic_info || value;
    const id = String(basic.singer_mid || basic.singerMid || basic.singerMID || basic.MID || basic.mid || '');
    const name = text(basic.name || basic.singerName || basic.Name);
    if (!mid(id) || !name) return null;
    return { artistId: id, name: name, artworkUrl: image(basic.singerPic || basic.AvatarUrl) || photo('T001', basic.singer_pmid || id),
      description: text((value.ex_info || {}).desc || value.description).slice(0, 10000), ...artistProfile(value, text) };
  }
  function requireAuth(context) {
    const login = account(context);
    if (!login.present) return failure('AUTH_REQUIRED');
    return !login.hasKey || login.uin === '0' ? failure('AUTH_EXPIRED') : null;
  }
  function cgi(path, params, state, context) {
    if (state.error) return failure(state.error);
    const cookie = cookieText(context);
    if (/[\r\n\u0000]/.test(cookie)) return failure('INVALID_RESPONSE');
    const comm = webComm(context);
    const values = Object.assign({ uin: comm.uin, cv: comm.cv, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8', notice: 0, platform: 'yqq.json', g_tk: comm.g_tk, g_tk_new_20200303: comm.g_tk_new_20200303, loginUin: account(context).uin, hostUin: 0 }, params);
    const query = Object.keys(values).map(function (key) { return encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key])); }).join('&');
    const headers = { Accept: 'application/json', Referer: 'https://y.qq.com/', 'User-Agent': UA };
    if (cookie) headers.Cookie = cookie;
    state.key = '@cgi'; state.guid = state.guid || guid(context);
    if (context.readOnlyStorage) state.readOnlyStorage = true;
    state.protocolStorage = state.protocolStorage || protocolStorage(context);
    return { request: { url: 'https://c.y.qq.com' + path + '?' + query, method: 'GET', headers: headers }, state: state };
  }
  function batch(nodes, state, context, lite) {
    const body = commBody(context, lite);
    Object.keys(nodes).forEach(function (key) { body[key] = nodes[key]; });
    state.key = '@batch';
    return send(body, state, context, lite);
  }
  function moduleCall(module, method, param) { return { module: module, method: method, param: param }; }
  function node(payload, key, context) {
    const entry = payload[key];
    if (!object(entry)) return failure('INVALID_RESPONSE');
    const error = statusError(statusCode(entry.code), context); if (error) return error;
    return object(entry.data) ? entry.data : failure('INVALID_RESPONSE');
  }
  function profile(state, context) {
    return cgi('/rsc/fcgi-bin/fcg_get_profile_homepage.fcg', { cid: 205360838, ct: 20, userid: 0, reqfrom: 1, reqtype: 0, needNewCode: 0 },
      Object.assign({}, state, { selfProfile: true, sessionTag: sessionTag(context) }), context);
  }
  function membershipBadge(info) {
    if (!object(info)) return undefined;
    // Match the QQ Music web client's active flags and official v10 badge assets.
    let label, kind, filename, annual;
    let level = statusCode(info.iCurLevel);
    if (statusCode(info.HugeVip) === 1) {
      label = '超级会员';
      kind = filename = 'svip';
      annual = statusCode(info.HugeYearFlag) === 1;
    } else if (statusCode(info.iVipFlag) === 1) {
      const deluxe = statusCode(info.iSuperVip) === 1;
      label = deluxe ? '绿钻豪华版' : '绿钻';
      kind = 'vip';
      filename = deluxe ? 'svip' : 'vip';
      annual = statusCode(info.iYearFlag) === 1;
    } else if (statusCode(info.ieight) === 1) {
      const deluxe = statusCode(info.itwelve) === 1;
      label = deluxe ? '豪华付费包' : '付费音乐包';
      kind = 'pay';
      filename = deluxe ? 'ssui' : 'sui';
      annual = statusCode(info.Ffbyear) === 1;
      level = statusCode(info.FfbLevel);
    } else return undefined;
    const badge = { label: (annual ? '年费' : '') + label };
    if (level > 0) {
      badge.label += ' Lv.' + level;
      const annualPrefix = annual ? (filename === 'ssui' ? 'y' : 'n') : '';
      badge.iconUrl = 'https://y.qq.com/mediastyle/lv-icon/v10/' + kind + '/2x/' + annualPrefix + filename + level + '.png';
    }
    return badge;
  }
  function appLoginContext(context, credential) {
    return Object.assign({}, context, { storage: Object.assign(protocolStorage(context), {
      appSession: JSON.stringify(credential), manualCookieTag: manualCookieTag(context)
    }) });
  }
  function qrCodeId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9._-]{1,256}$/.test(value);
  }
  const sessionCookieNames = ['uin', 'p_uin', 'wxuin', 'wxopenid', 'qqmusic_uin', 'qqmusic_key', 'qm_keyst',
    'p_skey', 'skey', 'p_lskey', 'lskey', 'login_type', 'qqmusic_guid'];
  function portableCookie(context) {
    const fields = cookieFields(context);
    return sessionCookieNames.filter(key => typeof fields[key] === 'string' && fields[key].length)
      .map(key => key + '=' + fields[key]).join('; ');
  }
  function importedCookieContext(context, cookie) {
    const storage = Object.assign(protocolStorage(context), { cookie, manualCookieTag: manualCookieTag(context) });
    delete storage.appSession;
    return Object.assign({}, context, { storage });
  }
  function webLogin(action, parameters, context) {
    const wechat = action === 'wechatWebLogin';
    const type = wechat ? '2' : '1';
    const names = ['qqmusic_key', 'qm_keyst', 'qqmusic_uin', 'uin', 'wxuin', 'login_type'];
    const resumed = parameters?.$continuation;
    if (!resumed) {
      const redirect = encodeURIComponent('https://y.qq.com/portal/wx_redirect.html?login_type=' + type + '&surl=https://y.qq.com/');
      const url = wechat
        ? 'https://open.weixin.qq.com/connect/qrconnect?appid=wx48db31d50e334801&response_type=code&scope=snsapi_login&state=STATE&redirect_uri=' + redirect
        : 'https://graph.qq.com/oauth2.0/show?which=Login&display=pc&response_type=code&client_id=100497308&redirect_uri=' + redirect;
      return { result: { hostEffect: { type: 'web.auth', parameters: { url,
        title: wechat ? '微信登录' : 'QQ 登录', freshProfile: true, cookieHosts: ['y.qq.com'], cookieNames: names,
        allowedHosts: ['*.qq.com', '*.gtimg.com', '*.gtimg.cn', '*.qpic.cn', '*.idqqimg.cn'] } },
        continuation: { action, sessionTag: sessionTag(context) } } };
    }
    if (resumed.state?.action !== action || resumed.state.sessionTag !== sessionTag(context)) return failure('CANCELLED');
    const effect = resumed.effect;
    if (effect?.ok !== true) return failure(['CANCELLED', 'NETWORK', 'TIMEOUT', 'PERMISSION_DENIED', 'UNSUPPORTED'].includes(effect?.code) ? effect.code : 'UNAVAILABLE');
    const fields = effect.result?.cookies;
    if (!object(fields)) return failure('INVALID_RESPONSE');
    if (fields.login_type && fields.login_type !== type) return failure('INVALID_RESPONSE');
    const key = fields.qqmusic_key || fields.qm_keyst;
    if (!musicToken(key)) return failure('AUTH_REQUIRED');
    const selected = [];
    for (const name of names) {
      const value = fields[name];
      if (value === undefined) continue;
      if (!musicToken(value)) return failure('INVALID_RESPONSE');
      selected.push(name + '=' + value);
    }
    const cookie = selected.join('; ');
    if (cookie.length > 16384) return failure('INVALID_RESPONSE');
    return verifyCookie(context, cookie);
  }
  function verifyCookie(context, cookie) {
    const candidate = importedCookieContext(context, cookie);
    if (account({ ...candidate, config: { ...candidate.config, uin: '' } }).uin === '0') return failure('AUTH_REQUIRED');
    const denied = requireAuth(candidate); if (denied) return denied;
    return profile({ stage: 'import-cookie-profile', previousSessionTag: sessionTag(context), cookie }, candidate);
  }
  function loginFeature(params, context) {
    const action = params.action;
    if (params.feature === 'login' && action === 'exportSession') {
      const denied = requireAuth(context); if (denied) return denied;
      const value = portableCookie(context);
      return value && value.length <= 16384 ? { result: { label: 'QQ Music Cookie', value } } : failure('UNAVAILABLE');
    }
    if (params.feature === 'login' && action === 'importCookie') {
      const raw = params.parameters?.cookie;
      if (typeof raw !== 'string' || !raw.trim() || raw.length > 16384 || /[\r\n\u0000]/.test(raw)) return failure('INVALID_RESPONSE');
      const cookie = portableCookie(importedCookieContext(context, raw.trim().replace(/^Cookie:\s*/i, '')));
      return verifyCookie(context, cookie);
    }
    if (params.feature === 'login' && (action === 'webLogin' || action === 'wechatWebLogin')) return webLogin(action, params.parameters, context);
    if (params.feature !== 'login' || !['appQrLogin', 'sessionState', 'logout'].includes(action)) return failure('UNSUPPORTED');
    if (action === 'sessionState') {
      const authenticated = requireAuth(context) === null;
      return { result: { authenticated: authenticated, kind: authenticated ? (appCredential(context) ? 'mobile' : 'web') : null } };
    }
    if (action === 'logout') {
      const storage = Object.assign(protocolStorage(context), { cookie: '', manualCookieTag: manualCookieTag(context) });
      delete storage.appSession;
      return finish(true, { protocolStorage: storage });
    }
    const continuation = (params.parameters || {}).$continuation;
    if (!continuation) {
      return requestAndroid('music.login.LoginServer', 'CreateQRCode', { tmeAppID: 'qqmusic', ct: 11, cv: 20090008 },
        { stage: 'app-login-qr', sessionTag: sessionTag(context) }, context, null, { ct: 23, cv: 0 });
    }
    const state = continuation.state, effect = continuation.effect;
    if (!object(state) || state.action !== action || !qrCodeId(state.qrcodeId) || !Number.isSafeInteger(state.expiresAt) ||
        state.expiresAt < Date.now() || state.expiresAt > Date.now() + APP_LOGIN_TTL_MS || state.sessionTag !== sessionTag(context)) return failure('AUTH_EXPIRED');
    if (!object(effect) || effect.ok !== true) {
      const code = effect?.code;
      if (code === 'CANCELLED') return { result: { status: 'cancelled' } };
      return failure(['AUTH_REQUIRED', 'AUTH_EXPIRED', 'NETWORK', 'TIMEOUT', 'INVALID_RESPONSE', 'PLUGIN', 'UNSUPPORTED', 'PERMISSION_DENIED'].includes(code) ? code : 'UNAVAILABLE');
    }
    const approved = effect.result;
    if (!object(approved) || !musicId(approved.musicId) || !musicToken(approved.token) ||
        approved.qrcodeId !== undefined && approved.qrcodeId !== state.qrcodeId) return failure('INVALID_RESPONSE');
    const id = Number(approved.musicId);
    return requestAndroid('music.login.LoginServer', 'Login', {
      musicid: Number.isSafeInteger(id) ? id : approved.musicId, qrCodeID: state.qrcodeId, token: approved.token
    }, { stage: 'app-login-exchange', sessionTag: state.sessionTag, approvedMusicId: approved.musicId }, context, null, { tmeLoginType: 6 });
  }
  // QQ returns song metadata and the ordered IDs on the same page. Never scan more pages to make an index.
  const snapshotPageSize = 30;
  function snapshotLimit(params, fallback) {
    if (params.includeTracks === false || !(params.includeTracks === true || params.metadataOnly === true || params.metadataLimit != null)) return 0;
    return Math.min(5000, Math.max(1, Number.isSafeInteger(params.metadataLimit) ? params.metadataLimit : fallback));
  }
  function attachSnapshot(result, rows, total, limit, context) {
    if (!limit || !Array.isArray(rows) || total !== rows.length || rows.length > 100000 ||
        result.trackCount !== undefined && result.trackCount !== total || !rows.every(row => mid(row?.mid))) return;
    result.trackCount = total;
    result.trackIds = rows.map(row => row.mid);
    result.tracks = distinctTracks(rows.slice(0, limit), row => track(row, context), limit);
  }
  function playlistDetail(playlistId, offset, limit) {
    return moduleCall('music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', { disstid: Number(playlistId),
      userinfo: 1, tag: 1, orderlist: 1, song_begin: offset, song_num: limit, onlysonglist: 0, enc_host_uin: '' });
  }
  function playlistRequest(params, stage, context) {
    const state = Object.assign({}, page(params), { stage: stage, playlistId: String(params.playlistId || '') });
    if (stage === 'playlist.get') {
      state.offset = 0;
      state.metadataLimit = snapshotLimit(params, 1);
    }
    if (state.playlistId.startsWith('personal:')) return personalPlaylistRequest(state, context);
    const chartMatch = /^chart:(\d{1,6})$/.exec(state.playlistId);
    if (chartMatch) return request('chart', 'musicToplist.ToplistInfoServer', 'GetDetail', { topid: Number(chartMatch[1]), offset: state.offset, num: state.metadataLimit ? snapshotPageSize : state.limit }, Object.assign(state, { chart: true }), context, false);
    if (!/^\d{1,16}$/.test(state.playlistId) || !Number.isSafeInteger(Number(state.playlistId))) return failure('NOT_FOUND');
    const detail = playlistDetail(state.playlistId, state.offset, state.metadataLimit ? snapshotPageSize : stage === 'playlist.get' ? 1 : state.limit);
    return request('playlist', detail.module, detail.method, detail.param, state, context, false);
  }
  function collection(params, context, save) {
    const denied = requireAuth(context); if (denied) return denied;
    if (save && typeof params.saved !== 'boolean') return failure('UNSUPPORTED');
    const id = String(params.id || ''); const type = params.type;
    const state = { stage: save ? 'mutation' : 'saved', id: id, type: type, allowEmpty: save, mutationSchema: type === 'album' ? 'zero-result' : 'code-only', sessionTag: sessionTag(context) };
    const login = account(context);
    if (type === 'playlist') {
      if (!/^\d{1,16}$/.test(id) || !Number.isSafeInteger(Number(id))) return failure('UNSUPPORTED');
      // The website passes its raw QQ uin Cookie for this particular CGI parameter.
      return request('collection', 'music.musicasset.PlaylistFav' + (save ? 'Write' : 'Read'), save ? params.saved ? 'FavPlaylist' : 'CancelFavPlaylist' : 'IsPlaylistFan', save ? { uin: cookieFields(context).uin || login.uin, v_playlistId: [Number(id)] } : { v_tid: [Number(id)] }, state, context, false);
    }
    if (!mid(id)) return failure('NOT_FOUND');
    if (type === 'album') return request('collection', 'music.musicasset.AlbumFav' + (save ? 'Write' : 'Read'), save ? params.saved ? 'FavAlbum' : 'CancelFavAlbum' : 'IsAlbumFan', { uin: login.uin, v_albumMid: [id] }, state, context, false);
    if (type === 'artist') return request('collection', 'Concern.ConcernSystemServer', save ? 'cgi_concern_user_v2' : 'cgi_qry_concern_status', save ? { opertype: params.saved ? 0 : 1, source: 0, userinfo: { usertype: 1, userid: id }, encrypt_singerid: 1 } : { vec_userinfo: [{ usertype: 1, userid: id }], opertype: 5, encrypt_singerid: 1 }, state, context, false);
    return failure('UNSUPPORTED');
  }
  function library(operation, params, context) {
    const denied = requireAuth(context); if (denied) return denied;
    const state = Object.assign(page(params), { stage: operation });
    const login = account(context);
    if (operation === 'library.likedTracks') return profile(Object.assign(state, { stage: 'liked-profile', metadataOnly: params.metadataOnly === true, metadataLimit: snapshotLimit(params, 1) }), context);
    if (operation === 'library.createdPlaylists') return beginOwnerProof(Object.assign(state, { ownerPurpose: 'library' }), context);
    if (operation === 'library.savedPlaylists' || operation === 'library.savedAlbums') return cgi('/fav/fcgi-bin/fcg_get_profile_order_asset.fcg', { ct: 20, cid: 205360956, userid: login.uin, reqtype: operation === 'library.savedPlaylists' ? 3 : 2, sin: state.offset, ein: state.offset + state.limit - (operation === 'library.savedAlbums' ? 1 : 0) }, state, context);
    const following = followedSingers(state.offset, state.limit);
    return request('library', following.module, following.method, following.param, state, context, false);
  }
  const recommendationShelf = () => moduleCall('music.recommend.RecommendFeed', 'get_recommend_feed', {});
  const personalStation = num => moduleCall('music.radioProxy.MbTrackRadioSvr', 'get_radio_track', { id: 99, num });
  const followedSingers = (offset, size) => moduleCall('music.concern.RelationList', 'GetFollowSingerList',
    { From: offset, Size: size, HostUin: '' });

  function accountHomeCards(data, context) {
    const cards = [];
    const liked = node(data, 'liked', context);
    const info = liked.dirinfo;
    const id = positiveId(info?.id);
    const first = Array.isArray(liked.songlist) && track(liked.songlist[0], context);
    if (statusCode(liked.code) === 0 && Number(info?.dirid) === 201 && id && first &&
        [liked.login_uin, info.host_uin].every(value => value == null || value === '' || String(value) === '0' ||
          ownerUin(value) === account(context).uin)) {
      const artwork = playlistArtwork(info) || first.artworkUrl;
      if (artwork) cards.push({ id: 'liked', title: '我喜欢', artworkUrl: artwork,
        target: { kind: 'content', contentRef: { type: 'playlist', contentId: id } } });
    }
    const following = node(data, 'following', context);
    for (const row of Array.isArray(following.List) ? following.List : []) {
      if (row?.IsFollow === false || statusCode(row?.IsFollow) === 0) continue;
      const singer = artist(row);
      if (!singer?.artworkUrl || !singer.name.trim()) continue;
      cards.push({ id: 'followed-' + singer.artistId, title: singer.name, subtitle: '你关注的歌手', artworkUrl: singer.artworkUrl,
        target: { kind: 'content', contentRef: { type: 'artist', contentId: singer.artistId } } });
      break;
    }
    return cards;
  }

  function personalPlaylistOwner(context) {
    const digest = sha1(utf8Bytes('qqmusic:personal:' + account(context).uin));
    return Array.from(digest.subarray(0, 12), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function personalPlaylistRequest(state, context) {
    const denied = requireAuth(context); if (denied) return denied;
    if (!['playlist.get', 'playlist.tracks'].includes(state.stage)) return failure('UNSUPPORTED');
    const match = /^personal:([0-9a-f]{24}):(releases|week|month):(latest|[1-9]\d{0,15})$/.exec(state.playlistId);
    if (!match || match[1] !== personalPlaylistOwner(context)) return failure('NOT_FOUND');
    const [, , series, value] = match;
    const metadata = state.stage === 'playlist.get';
    let query;
    if (series === 'releases') {
      if (!Number.isSafeInteger(Number(value))) return failure('NOT_FOUND');
      query = moduleCall('music.srfDissInfo.DissInfo', 'CgiGetDiss', { disstid: Number(value), dirid: 0,
        song_begin: metadata ? 0 : state.offset, song_num: metadata ? (state.metadataLimit ? snapshotPageSize : 1) : state.limit, tag: 1 });
    } else {
      if (series === 'week' && value !== 'latest' || series === 'month' && value === 'latest') return failure('NOT_FOUND');
      query = rankModule(series, series === 'week' ? '' : value);
      if (!query) return failure('NOT_FOUND');
    }
    return recommendationRequest({ personal: query }, Object.assign(state, { stage: 'personal-playlist', series, value, metadata }), context);
  }

  function personalPlaylistResult(data, state, context) {
    const content = node(data, 'personal', context);
    if (content.error) return content;
    let title, artwork = '', count, rows;
    if (state.series === 'releases') {
      const info = content.dirinfo;
      if (!info || String(info.id) !== state.value || Number(info.dirid) !== 203) return failure('NOT_FOUND');
      rows = content.songlist;
      if (!Array.isArray(rows)) return failure('INVALID_RESPONSE');
      const metadata = playlist(info);
      title = releaseTitle(metadata?.title);
      artwork = metadata?.artworkUrl;
      count = statusCode(content.total_song_num) ?? metadata?.trackCount;
    } else {
      rows = rankTrackRows(content);
      if (!rows) return failure('INVALID_RESPONSE');
      title = state.series === 'week' ? '一周听歌排行' : Number(state.value.slice(4)) + '月听歌排行';
    }
    const tracks = distinctTracks(rows, row => track(row, context), rows.length);
    if (rows.length && !tracks.length) return failure('INVALID_RESPONSE');
    if (state.series !== 'releases') count = tracks.length;
    if (state.metadata) {
      const result = { playlistId: state.playlistId, title, artworkUrl: artwork || tracks[0]?.artworkUrl || '' };
      if (Number.isSafeInteger(count) && count >= 0) result.trackCount = count;
      if (state.series === 'releases' && !Number(content.hasmore)) {
        attachSnapshot(result, rows, statusCode(content.total_song_num), state.metadataLimit, context);
      } else if (state.series !== 'releases' && tracks.length === rows.length) {
        attachSnapshot(result, rows, count, state.metadataLimit, context);
      }
      return { result };
    }
    if (state.series === 'releases') return paged(tracks, state, count, undefined, rows.length);
    return paged(tracks.slice(state.offset, state.offset + state.limit), state, count);
  }

  function userRank(state, context) {
    const rank = rankModule(state.period, state.date);
    const nodes = { rank };
    if (state.withDates) nodes.dates = moduleCall(rank.module, 'GetBar',
      { type: rank.param.type, optionType: 1, uin: '', version: 'v2', token: '' });
    return recommendationRequest(nodes, { ...state, stage: 'user-play-records' }, context);
  }

  function recommendationRequest(nodes, state, context) {
    const denied = requireAuth(context); if (denied) return denied;
    const accountId = account(context).uin;
    const credential = appCredential(context);
    const fields = cookieFields(context);
    const musicKey = credential?.musicKey || decodedCookie(fields.qqmusic_key || fields.qm_keyst);
    const comm = Object.assign(webComm(context), { ct: 19, cv: 1845, uin: accountId });
    if (musicKey) comm.authst = musicKey;
    if (credential) Object.assign(comm, { qq: accountId, tmeLoginType: credential.loginType });
    return send(Object.assign({ comm }, nodes), Object.assign(state, { key: '@batch', sessionTag: sessionTag(context) }), context, false);
  }

  function radioRequest(params, context, retry = false) {
    if (params.mode && params.mode !== 'default' && !(params.similar === true && params.mode === 'SIMILAR')) return failure('UNSUPPORTED');
    let recent;
    try { recent = typeof params.recentTrackIds === 'string' ? JSON.parse(params.recentTrackIds) : params.recentTrackIds || []; }
    catch (_) { return failure('INVALID_RESPONSE'); }
    if (!Array.isArray(recent) || recent.length > 200 || !recent.every(mid)) return failure('INVALID_RESPONSE');
    if (params.similar === true) {
      let seeds;
      try { seeds = typeof params.seedTrackIds === 'string' ? JSON.parse(params.seedTrackIds) : params.seedTrackIds; }
      catch (_) { return failure('INVALID_RESPONSE'); }
      if (!Array.isArray(seeds) || !seeds.length || seeds.length > 200 || !seeds.every(mid)) return failure('INVALID_RESPONSE');
      const unique = [...new Set(seeds)];
      // Rotate up to ten entrance songs per request to keep the catalog preflight bounded.
      const offset = recent.length % unique.length;
      const selected = unique.slice(offset).concat(unique.slice(0, offset)).slice(0, 10);
      return recommendationRequest({ seedInfo: moduleCall('music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo',
        { ctx: 0, client: 1, mids: selected, types: selected.map(() => 0), modify_stamp: selected.map(() => 0) }) },
        { stage: 'similar-seeds', seeds: unique, selected, recent }, context);
    }
    return recommendationRequest({ radio: personalStation(10) }, { stage: 'personal-radio', recent, retry }, context);
  }

  function podcastRequest(action, params, context) {
    if (params.kind) return failure('UNSUPPORTED');
    const window = featurePage(params, action === 'search' ? 30 : 50, 100);
    if (!window) return failure('INVALID_RESPONSE');
    const { offset, limit } = window;
    if (action === 'search') {
      if (typeof params.query !== 'string' || !params.query.trim() || params.query.length > 1000) return failure('INVALID_RESPONSE');
      return request('audio', 'music.search.SearchCgiService', 'DoSearchForQQMusicMobile', {
        query: params.query.trim(), search_type: 15, page_num: Math.floor(offset / limit) + 1, num_per_page: limit,
        highlight: 0, searchid: '', nqc_flag: 0, page_id: 1, grp: 1,
      }, { stage: 'podcast-search', offset, limit }, context, true);
    }
    if (!mid(params.id)) return failure('NOT_FOUND');
    if (action === 'podcastProgram') return detail(params.id, 'podcast-episode', context);
    if (!['podcastDetail', 'podcastPrograms'].includes(action)) return failure('UNSUPPORTED');
    const albumId = params.id;
    const modules = { episodes: moduleCall('music.musichallAlbum.AlbumSongList', 'GetAlbumSongList',
      { albumid: 0, albumMid: albumId, begin: offset, num: limit, order: 2 }) };
    if (action === 'podcastDetail') modules.show = moduleCall('music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', { albumMid: albumId });
    return batch(modules, { stage: 'podcast-album', action, albumId, offset }, context, false);
  }

  function feed(params, context, kind) {
    const state = Object.assign(page(params), { stage: 'feed', feedKind: kind, categoryId: String(params.categoryId || (kind === 'discover' ? '3317' : '')) });
    const nodes = kind === 'discover' ? { categories: moduleCall('music.web_category_svr', 'get_hot_category', { location: 0 }) } : {};
    if (/^\d{1,8}$/.test(state.categoryId)) {
      nodes.category = moduleCall('playlist.PlayListPlazaServer', 'get_playlist_by_category', { id: Number(state.categoryId), curPage: Math.floor(state.offset / state.limit) + 1, size: state.limit, order: 5, titleid: Number(state.categoryId) });
    } else {
      if (!state.categoryId || state.categoryId === 'recommend') nodes.recommend = moduleCall('music.playlist.PlaylistSquare', 'GetRecommendFeed', { From: state.offset, Size: state.limit });
      if (!state.categoryId || state.categoryId === 'tracks') nodes.songs = moduleCall('newsong.NewSongServer', 'get_new_song_info', { type: 5 });
      if (!state.categoryId || state.categoryId === 'albums') nodes.albums = moduleCall('newalbum.NewAlbumServer', 'get_new_album_info', { area: 1, start: state.offset, sin: 0, num: state.limit });
      if (state.categoryId === 'charts') nodes.charts = moduleCall('musicToplist.ToplistInfoServer', 'GetAll', {});
      if (kind === 'discover' && state.categoryId === 'radio') nodes.stations = moduleCall('pf.radiosvr', 'GetRadiolist', { uin: requireAuth(context) ? '0' : account(context).uin });
      if (Object.keys(nodes).length === (kind === 'discover' ? 1 : 0)) return failure('UNSUPPORTED');
    }
    if (kind === 'home' && !state.offset && !state.categoryId && !requireAuth(context) && !params.publicOnly) {
      state.rankMonth = previousRankMonth(Date.now());
      const frame = recommendationRequest(Object.assign(nodes, {
        shelf: recommendationShelf(), radio: personalStation(10), recent: recentSongsModule(1),
        weekRank: rankModule('week'), monthRank: rankModule('month', state.rankMonth),
        liked: moduleCall('music.srfDissInfo.DissInfo', 'CgiGetDiss',
          { disstid: 0, dirid: 201, tag: true, song_begin: 0, song_num: 1, userinfo: true, orderlist: true }),
        following: followedSingers(0, 3)
      }), state, context);
      if (frame.request) frame.request.errorResponse = true;
      return frame;
    }
    return batch(nodes, state, context, false);
  }
  function mutation(params, context, operation) {
    const denied = requireAuth(context); if (denied) return denied;
    if (operation === 'playlist.create') {
      const title = String(params.title || '').trim(); const desc = String(params.description || '');
      if (!title || title.length > 20 || desc.length > 2000) return failure('UNSUPPORTED');
      if ((params.privacy !== undefined && typeof params.privacy !== 'boolean') || (params.type !== undefined && params.type !== 'NORMAL')) return failure('UNSUPPORTED');
      return request('mutation', 'music.musicasset.PlaylistBaseWrite', 'AddPlaylist', { dirName: title, dirDesc: desc, dirPicUrl: '', taglist: '', dirShow: params.privacy ? 2 : 1 }, { stage: 'created', title: title, description: desc, sessionTag: sessionTag(context) }, context, false);
    }
    if (operation === 'track.like') {
      if (!mid(params.trackId)) return failure('NOT_FOUND');
      if (typeof params.liked !== 'boolean') return failure('UNSUPPORTED');
      return batch({
        tracks: moduleCall('music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo', trackInfoParams([params.trackId])),
        favorite: moduleCall('music.srfDissInfo.DissInfo', 'CgiGetDiss',
          { disstid: 0, dirid: 201, tag: true, song_begin: 0, song_num: 1, userinfo: true, orderlist: true }),
      }, { stage: 'like-detail', trackIds: [params.trackId], liked: params.liked, sessionTag: sessionTag(context) }, context, false);
    }
    if (!/^\d{1,16}$/.test(String(params.playlistId || ''))) return failure('UNSUPPORTED');
    if (operation === 'playlist.update' && ((params.title !== undefined && (!String(params.title).trim() || String(params.title).trim().length > 20)) || String(params.description || '').length > 2000)) return failure('UNSUPPORTED');
    if (/Tracks$/.test(operation) && (!Array.isArray(params.trackIds) || params.trackIds.length < 1 ||
        params.trackIds.length > (operation === 'playlist.reorderTracks' ? 1000 : 100) || !params.trackIds.every(mid))) return failure('UNSUPPORTED');
    if (operation === 'playlist.addTracks' || operation === 'playlist.removeTracks') params = { ...params, trackIds: [...new Set(params.trackIds)] };
    if (!positiveId(String(params.playlistId))) return failure('UNSUPPORTED');
    return beginOwnerProof({ ownerPurpose: 'mutation', mutation: operation, params: params, playlistId: String(params.playlistId) }, context);
  }
  function searchRequest(state, context) {
    const desktop = state.searchTransport === 'desktop';
    const mobile = state.searchTransport === 'mobile';
    const params = {
      query: state.query, search_type: state.searchType, page_num: Math.floor(state.searchOffset / state.fetchSize) + 1,
      num_per_page: state.fetchSize, searchid: state.searchId,
    };
    if (desktop) params.remoteplace = 'yqq.yqq.yqq';
    else Object.assign(params, { highlight: 0, nqc_flag: 0, page_id: 1, grp: 1 });
    if (mobile) Object.assign(params, { selectors: {}, vec_selectors: [] });
    const method = desktop ? 'DoSearchForQQMusicDesktop' : mobile ? 'DoSearchForQQMusicMobile' : 'DoSearchForQQMusicLite';
    return request('request', 'music.search.SearchCgiService', method, params, state, context, !desktop);
  }
  function searchFallback(state, context) {
    const hops = state.searchHops || 1;
    const next = state.searchTransport === 'desktop' ? 'lite' : state.searchTransport === 'lite' ? 'mobile' : null;
    if (!next || hops >= 4 || state.searchItems?.length) return null;
    return searchRequest({ ...state, searchTransport: next, searchHops: hops + 1 }, context);
  }
  function searchId(type) {
    // Public request correlation follows the website formula; this is not key/IV entropy.
    const kind = { track: 3, album: 4, playlist: 6, artist: 1 }[type];
    const now = new Date();
    const millis = 1000 * (3600 * now.getHours() + 60 * now.getMinutes() + now.getSeconds()) + now.getMilliseconds();
    return (BigInt(kind) * 18014398509481984n + BigInt(Math.round(Math.random() * 4194304)) * 4294967296n + BigInt(millis)).toString();
  }
  function searchSuggestions(params) {
    const query = typeof params.query === 'string' ? params.query.trim() : '';
    if (!query || query.length > 256) return { result: { items: [] } };
    const url = 'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?format=json&platform=yqq.json&utf8=1&uin=0&key=';
    return { request: {
      url: url + encodeURIComponent(query), method: 'GET', headers: { Accept: 'application/json', Referer: 'https://y.qq.com/', 'User-Agent': UA },
      errorResponse: true,
    }, state: { key: '@cgi', stage: 'suggestions', query: query } };
  }
  function fallbackSuggestions(state, context) {
    return searchRequest({
      stage: 'suggestions-fallback', query: state.query, searchTransport: 'lite', searchType: 0,
      searchId: searchId('track'), searchOffset: 0, fetchSize: 20,
    }, Object.assign({}, context, { config: {}, storage: {} }));
  }
  function suggestions(groups, limit) {
    const items = new Map();
    for (const [type, rows] of groups) {
      for (const row of rows) {
        const name = object(row) && (row.name || row.title);
        if (!name || typeof name !== 'string' || !mid(row.mid)) continue;
        const label = text(name).trim();
        const key = type + ':' + row.mid;
        if (!label || label.length > 1000 || items.has(key)) continue;
        items.set(key, { id: row.mid, type: type, name: label });
        if (items.size >= limit) return { result: { items: Array.from(items.values()) } };
      }
    }
    return { result: { items: Array.from(items.values()) } };
  }
  const socialFeatures = createSocialFeatures({ request, requestAndroid, detail, profile, profileOwner, validNickname, cgi, requireAuth,
    sessionTag, account, appCredential, collection, mid, positiveId, text, image, playlist, profileFavorite, membershipBadge,
    relationRequest: recommendationRequest, node, artist });
  function linkResult(type, contentId) {
    return { result: { contentRef: { providerId: 'qqmusic', type, contentId } } };
  }
  function resolveMusicLink(url, context, allowShort) {
    const link = musicLink(url);
    if (!link) return { result: null };
    if (link.short) return allowShort ? { request: { url: link.short, method: 'GET', includeFinalUrl: true },
      state: { stage: 'short-link' } } : { result: null };
    if (link.type === 'playlist' || !/^\d+$/.test(link.id)) return linkResult(link.type, link.id);
    const state = { stage: 'link-detail', type: link.type, id: link.id };
    if (link.type === 'track') return request('detail', 'music.pf_song_detail_svr', 'get_song_detail_yqq', { song_id: Number(link.id) }, state, context, false);
    if (link.type === 'artist') return request('detail', 'musichall.song_list_server', 'GetSingerSongList',
      { singerId: Number(link.id), order: 1, begin: 0, num: 1 }, state, context, false);
    if (link.type === 'album') return request('detail', 'music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', { albumId: Number(link.id) }, state, context, false);
    return { result: null };
  }
  const operations = {
    'links.resolve': (params, context) => resolveMusicLink(params.url, context, true),
    'catalog.tracks': function (params, context) {
      const ids = params.trackIds;
      if (!Array.isArray(ids) || ids.length > 100 || !ids.every(mid)) return failure('INVALID_RESPONSE');
      if (!ids.length) return { result: [] };
      return request('tracks', 'music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo', trackInfoParams(ids),
        { stage: 'batch-tracks', ids }, context, false);
    },
    'feed.home': function (params, context) { return feed(params, context, 'home'); }, 'feed.discover': function (params, context) { return feed(params, context, 'discover'); },
    'catalog.search': function (params, context) {
      const state = Object.assign(page(params), { stage: 'search', type: params.type || 'track', typed: Number(context.apiVersion) >= 2, query: String(params.query || '').trim() });
      const types = { track: 0, artist: 1, album: 2, playlist: 3 };
      if (!Object.hasOwn(types, state.type)) return failure('UNSUPPORTED');
      state.searchType = types[state.type];
      state.searchTransport = requireAuth(context) ? 'lite' : 'desktop';
      state.searchId = searchId(state.type);
      state.searchHops = 1;
      state.fetchSize = Math.max(20, state.limit || 20);
      state.searchOffset = state.offset;
      return searchRequest(state, context);
    },
    'catalog.track': function (params, context) { return detail(params.trackId, 'detail', context); },
    'lyrics.get': function (params, context) { return detail(params.trackId, 'lyrics-detail', context); },
    'playback.qualities': function (params, context) {
      const denied = requireAuth(context);
      return denied || playbackCatalog(params.trackId, 'playback-qualities', context, { sessionTag: sessionTag(context) });
    },
    'playback.resolve': function (params, context) {
      const denied = requireAuth(context); if (denied) return denied;
      const quality = String(params.quality || 'standard').trim().toLowerCase();
      if (!Object.hasOwn(AUDIO_FORMATS, quality)) return failure('UNAVAILABLE');
      const state = { quality: quality, sessionTag: sessionTag(context) };
      return quality === 'standard' && !appCredential(context) ? detail(params.trackId, 'playback-detail', context, state) : playbackCatalog(params.trackId, 'playback-detail', context, state);
    },
    'playlist.get': function (params, context) { return playlistRequest(params, 'playlist.get', context); },
    'playlist.tracks': function (params, context) { return playlistRequest(params, 'playlist.tracks', context); },
    'album.get': function (params, context) {
      const id = params.albumId;
      if (!mid(id)) return failure('NOT_FOUND');
      const metadataLimit = snapshotLimit(params, 30);
      const state = { stage: 'album.get', id, metadataLimit };
      if (metadataLimit) return batch({
        album: moduleCall('music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', { albumMid: id }),
        albumTracks: moduleCall('music.musichallAlbum.AlbumSongList', 'GetAlbumSongList',
          { albumid: 0, albumMid: id, begin: 0, num: snapshotPageSize, order: 2 }),
      }, state, context, false);
      return request('album', 'music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', { albumMid: id }, state, context, false);
    },
    'album.tracks': function (params, context) {
      const state = Object.assign(page(params), { stage: 'album.tracks', id: params.albumId });
      return mid(params.albumId) ? request('albumTracks', 'music.musichallAlbum.AlbumSongList', 'GetAlbumSongList', { albumid: 0, albumMid: params.albumId, begin: state.offset, num: state.limit, order: 2 }, state, context, false) : failure('NOT_FOUND');
    },
    'artist.get': function (params, context) {
      const id = params.artistId;
      if (!mid(id)) return failure('NOT_FOUND');
      return batch({
        artist: moduleCall('music.musichallSinger.SingerInfoInter', 'GetSingerDetail', { singer_mids: [id], ex_singer: 1, wiki_singer: 1, group_singer: 0, pic: 1, photos: 0 }),
        artistTracks: moduleCall('musichall.song_list_server', 'GetSingerSongList', { singerMid: id, order: 1, begin: 0, num: 1 }),
        artistAlbums: moduleCall('music.musichallAlbum.AlbumListServer', 'GetAlbumList', { singerMid: id, order: 0, begin: 0, num: 1, songNumTag: 0, singerID: 0 }),
        videos: moduleCall('MvService.MvInfoProServer', 'GetSingerMvList', { singermid: id, order: 0, count: 1, start: 0 }),
      }, { stage: 'artist.get', id }, context, false);
    },
    'artist.tracks': function (params, context) {
      const state = Object.assign(page(params), { stage: 'artist.tracks', id: params.artistId });
      return mid(params.artistId) ? request('artistTracks', 'musichall.song_list_server', 'GetSingerSongList', { singerMid: params.artistId, order: 1, begin: state.offset, num: state.limit }, state, context, false) : failure('NOT_FOUND');
    },
    'artist.albums': function (params, context) {
      const state = Object.assign(page(params), { stage: 'artist.albums', id: params.artistId });
      return mid(params.artistId) ? request('artistAlbums', 'music.musichallAlbum.AlbumListServer', 'GetAlbumList', { singerMid: params.artistId, order: 0, begin: state.offset, num: state.limit, songNumTag: 0, singerID: 0 }, state, context, false) : failure('NOT_FOUND');
    },
    'account.get': function (_, context) {
      if (!account(context).present) return finish(null, { guid: guid(context), protocolStorage: protocolStorage(context) });
      const denied = requireAuth(context); return denied || profile({ stage: 'account' }, context);
    },
    'track.liked': function (params, context) {
      const denied = requireAuth(context); if (denied) return denied;
      if (params.trackIds !== undefined) {
        const ids = params.trackIds;
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || ids.some(function (id) { return typeof id !== 'string' || !mid(id); }) || new Set(ids).size !== ids.length) return failure('UNSUPPORTED');
        return request('liked', 'music.musicasset.SongFavRead', 'IsSongFanByMid', { v_songMid: ids }, { stage: 'saved-tracks', ids: ids }, context, false);
      }
      return mid(params.trackId) ? request('liked', 'music.musicasset.SongFavRead', 'IsSongFanByMid', { v_songMid: [params.trackId] }, { stage: 'saved', type: 'track', id: params.trackId }, context, false) : failure('NOT_FOUND');
    },
    'collection.saved': function (params, context) { return collection(params, context, false); },
    'collection.save': function (params, context) { return collection(params, context, true); },
    'feature.invoke': function (params, context) {
      if (params.feature === 'discovery') {
        const modules = discoveryModules(params.action, page(params.parameters || {}).limit || 12);
        if (modules) return batch(modules, { stage: 'catalog-discovery', action: params.action }, context, false);
      }
      if (params.feature === 'social' && params.action === 'songWiki') {
        return detail(params.parameters?.songId, 'wiki-detail', context);
      }
      const social = socialFeatures.invoke(params, context); if (social) return social;
      const input = params.parameters || {};
      if (params.feature === 'playback' && params.action === 'alternateVersion') return alternateVersions(input.trackId, context);
      if (params.feature === 'cloud' && params.action === 'cloudSongs') {
        const denied = requireAuth(context); if (denied) return denied;
        const window = featurePage(input, 30, 200);
        if (!window) return failure('INVALID_RESPONSE');
        return recommendationRequest({ files: moduleCall('music.WeiyunMusic.WeiyunMusicRead', 'GetMatchAudio',
          { uin: account(context).uin, file_id: '', page_no: Math.floor(window.offset / cloudPageSize) + 1, page_size: cloudPageSize }) },
          { stage: 'cloud-files', ...window }, context);
      }
      if (params.feature === 'podcasts') return podcastRequest(params.action, input, context);
      if (params.feature === 'discovery' && params.action === 'stationTracks') {
        if (!positiveId(input.id) || Number(input.id) === 99) return failure('INVALID_RESPONSE');
        const id = Number(input.id);
        return request('station', 'pf.radiosvr', 'GetRadiosonglist', { id, firstplay: 0, num: 9 },
          { stage: 'station-tracks', id }, context, false);
      }
      if (params.feature === 'stats' && params.action === 'userPlayRecordPeriods') return { result: ['week', 'month'] };
      if (params.feature === 'stats' && ['userPlayRecords', 'userPlayRecordPage'].includes(params.action)) {
        const denied = requireAuth(context); if (denied) return denied;
        const period = input.period || (input.allTime ? 'allTime' : 'week');
        if (!rankModule(period) || input.allTime === true) return failure('UNSUPPORTED');
        if (typeof input.userId !== 'string' || !input.userId.startsWith('enc:') || input.userId.length > 260) return failure('NOT_FOUND');
        const date = input.date ?? '';
        if (!rankModule(period, date)) return failure('INVALID_RESPONSE');
        const state = { userId: input.userId, period, date, withDates: params.action === 'userPlayRecordPage' };
        if (context.account?.userId) {
          if (context.account.userId !== input.userId) return failure('PERMISSION_DENIED');
          return userRank(state, context);
        }
        return profile({ ...state, stage: 'rank-owner' }, context);
      }
      if (params.feature === 'stats' && params.action === 'listeningStatsReport') {
        const plan = listeningReportPlan(input, Date.now());
        return plan.error ? plan : recommendationRequest(plan.modules, plan.state, context);
      }
      if (params.feature === 'stats' && params.action === 'recentSongs') {
        const denied = requireAuth(context); if (denied) return denied;
        const requested = params.parameters?.limit;
        const limit = Number.isInteger(requested) ? Math.max(1, Math.min(100, requested)) : 100;
        const recent = recentSongsModule(limit);
        return request('recent', recent.module, recent.method, recent.param,
          { stage: 'recent-songs', limit, sessionTag: sessionTag(context) }, context, false);
      }
      if (params.feature === 'history' && params.action === 'recordPlaybackDuration') {
        const denied = requireAuth(context); if (denied) return denied;
        const { songId, playedDurationMs, endedAtMs } = params.parameters || {};
        if (!Number.isSafeInteger(playedDurationMs) || playedDurationMs < 0 ||
            !Number.isSafeInteger(endedAtMs) || endedAtMs < 1000) return failure('INVALID_RESPONSE');
        const playedSeconds = Math.floor(playedDurationMs / 1000);
        if (playedSeconds === 0) return { result: false };
        return detail(songId, 'history-track', context, {
          playedSeconds, endedAt: Math.floor(endedAtMs / 1000), sessionTag: sessionTag(context)
        });
      }
      if (params.feature === 'discovery' && params.action === 'dailySongs') {
        return recommendationRequest({ shelf: recommendationShelf() }, { stage: 'daily-shelf' }, context);
      }
      if (params.feature === 'discovery' && params.action === 'personalRadio') return radioRequest(params.parameters || {}, context);
      if (params.feature === 'discovery' && params.action === 'searchSuggestions') return searchSuggestions(params.parameters || {});
      return loginFeature(params, context);
    }
  };
  ['library.likedTracks', 'library.createdPlaylists', 'library.savedPlaylists', 'library.savedAlbums', 'library.followedArtists'].forEach(function (operation) {
    operations[operation] = function (params, context) { return library(operation, params, context); };
  });
  ['track.like', 'playlist.create', 'playlist.update', 'playlist.delete', 'playlist.addTracks', 'playlist.removeTracks', 'playlist.reorderTracks'].forEach(function (operation) {
    operations[operation] = function (params, context) { return mutation(params, context, operation); };
  });
  operations.onResponse = function (operation, response, state, context) {
    if (state.stage === 'short-link') {
      if (response.status < 200 || response.status >= 300) return { result: null };
      return resolveMusicLink(response.finalUrl, context, false);
    }
    if (state.androidPending) {
      if (state.sessionTag && state.sessionTag !== sessionTag(context)) return authError(context);
      const data = readResponse(response, state.key, context, false, false);
      if (data.error) return data;
      const session = androidSession(data.session, context.device);
      if (!session) return failure('INVALID_RESPONSE');
      state.androidSession = session;
      if (session.installationId && !context.readOnlyStorage) state.protocolStorage.androidSession = JSON.stringify(session);
      const pending = state.androidPending;
      delete state.androidPending;
      return requestAndroid(pending.module, pending.method, pending.param, state, context, pending.credential, pending.commOverrides);
    }
    if (state.stage === 'import-cookie-profile') {
      if (operation !== 'feature.invoke' || state.previousSessionTag !== sessionTag(context)) return failure('AUTH_EXPIRED');
      const candidate = importedCookieContext(context, state.cookie);
      const data = readResponse(response, state.key, candidate, false, state.ag1);
      if (data.error) return data;
      const owner = profileOwner(data, candidate, state);
      if (!owner || !validNickname(data.creator?.nick)) return failure('INVALID_RESPONSE');
      return finish({ authenticated: true, accountId: 'enc:' + owner.encryptedUin }, { protocolStorage: candidate.storage, guid: state.guid });
    }
    if (state.stage === 'app-login-profile') {
      if (operation !== 'feature.invoke' || state.previousSessionTag !== sessionTag(context)) return failure('AUTH_EXPIRED');
      const candidate = appLoginContext(context, state.appCredential);
      const data = readResponse(response, state.key, candidate, false, state.ag1);
      if (data.error) return data;
      const owner = profileOwner(data, candidate, state);
      if (!owner || !validNickname(data.creator?.nick)) return failure('INVALID_RESPONSE');
      state.protocolStorage = Object.assign(protocolStorage(context), state.protocolStorage, {
        appSession: JSON.stringify(state.appCredential), cookie: '', manualCookieTag: manualCookieTag(context)
      });
      return finish({ authenticated: true, accountId: 'enc:' + owner.encryptedUin, displayName: text(data.creator.nick), avatarUrl: image(data.creator.headpic) }, state);
    }
    if (state.sessionTag && state.sessionTag !== sessionTag(context)) return authError(context);
    if (state.stage === 'history-listening') {
      if (state.cloudError) return failure(state.cloudError);
      return response.status >= 200 && response.status < 300 ? { result: true } : failure('NETWORK');
    }
    const data = readResponse(response, state.key, context, state.allowEmpty, state.ag1);
    if (state.stage?.startsWith('social-')) return socialFeatures.response(data, state, context);
    if (state.stage === 'history-cloud') {
      const rejected = data.error ? data : statusError(statusCode(data.ret), context);
      if (rejected && ['AUTH_EXPIRED', 'AUTH_REQUIRED'].includes(rejected.error)) return rejected;
      state.stage = 'history-listening';
      if (rejected) state.cloudError = rejected.error;
      return { request: listeningRequest(state, account(context).uin), state };
    }
    if (state.stage === 'account-membership') {
      const membership = membershipBadge(data.infoMap?.[account(context).uin]);
      if (membership) state.profile.membership = membership;
      return finish(state.profile, state);
    }
    if (data.error) {
      if (state.stage === 'song-wiki' && state.attributes.length) return songWiki(state, () => ({}), v => track(v, context), image, text);
      if (state.stage === 'feed' && state.sessionTag && state.feedKind === 'home') {
        return feed({ offset: state.offset, limit: state.limit, publicOnly: true }, context, 'home');
      }
      if (state.playbackCatalog && !state.appPlayback) return playbackCatalogFallback(state, context);
      if (state.stage === 'suggestions') return fallbackSuggestions(state, context);
      if (state.stage === 'album.tracks' && state.albumMetadata) return finish(state.albumMetadata, state);
      if (['search', 'suggestions-fallback'].includes(state.stage) && ['AUTH_REQUIRED', 'AUTH_EXPIRED', 'UNAVAILABLE', 'INVALID_RESPONSE'].includes(data.error)) {
        const fallback = searchFallback(state, context); if (fallback) return fallback;
      }
      return state.ownerPurpose === 'read' ? finish(state.readonlyPlaylist, state) : data;
    }
    if (state.stage === 'alternate-list') return checkAlternateVersions(data, state, context);
    if (state.stage === 'alternate-keys') return playableAlternate(data, state, context);
    if (state.stage === 'cloud-files') {
      const files = node(data, 'files', context);
      if (files.error) return files;
      if (files.code !== undefined) {
        const error = statusError(statusCode(files.code), context); if (error) return error;
      }
      return cloudPage(files, state, raw => track(raw, { apiVersion: 2 }),
        id => 'cloud:' + Array.from(sha1(utf8Bytes(id)), b => b.toString(16).padStart(2, '0')).join(''), decodeBase64);
    }
    if (state.stage === 'station-tracks') {
      if (data.id != null && Number(data.id) !== state.id || !Array.isArray(data.track_list)) return failure('INVALID_RESPONSE');
      const tracks = distinctTracks(data.track_list, row => track(row, context), 9);
      return tracks.length ? { result: { tracks } } : failure('UNAVAILABLE');
    }
    if (state.stage === 'podcast-search') {
      const error = statusError(statusCode(data.code), context); if (error) return error;
      const rows = data.body?.item_audio;
      const totalCount = statusCode(data.meta?.sum);
      if (totalCount == null || totalCount < 0 || !Array.isArray(rows) && !(rows == null && totalCount === 0)) return failure('INVALID_RESPONSE');
      const window = (rows || []).slice(state.offset % state.limit);
      const podcasts = window.map(raw => podcastFromAlbum(raw, album)).filter(Boolean);
      return { result: { podcasts, totalCount, fetchedCount: window.length, hasMore: window.length > 0 && state.offset + window.length < totalCount } };
    }
    if (state.stage === 'podcast-album') {
      const episodes = node(data, 'episodes', context);
      if (episodes.error) return episodes;
      const totalCount = statusCode(episodes.totalNum);
      if (episodes.albumMid !== state.albumId || !Array.isArray(episodes.songList) || totalCount == null || totalCount < 0) return failure('INVALID_RESPONSE');
      const programs = episodes.songList.map(row => podcastProgram(row, state.albumId, raw => track(raw, { apiVersion: 2 }))).filter(Boolean);
      const fetchedCount = episodes.songList.length;
      const nextOffset = state.offset + fetchedCount;
      const result = { programs, totalCount, fetchedCount, nextOffset, hasMore: fetchedCount > 0 && nextOffset < totalCount };
      if (state.action === 'podcastDetail') {
        const info = node(data, 'show', context);
        if (info.error) return info;
        const podcast = podcastFromAlbum({ ...info.basicInfo, singer: info.singer?.singerList, totalNum: totalCount }, album);
        if (!podcast || podcast.id !== state.albumId) return failure('NOT_FOUND');
        result.podcast = podcast;
      }
      return { result };
    }
    if (state.stage === 'podcast-episode') {
      const song = data.track_info;
      if (song?.mid !== state.trackId || !mid(song.album?.mid)) return failure('NOT_FOUND');
      const episode = podcastProgram({ songInfo: song }, song.album.mid, raw => track(raw, { apiVersion: 2 }));
      return episode ? { result: episode } : failure('INVALID_RESPONSE');
    }
    if (state.stage === 'rank-owner') {
      const owner = profileOwner(data, context, state);
      if (!owner || 'enc:' + owner.encryptedUin !== state.userId) return failure('PERMISSION_DENIED');
      return userRank(state, context);
    }
    if (state.stage === 'user-play-records') {
      const dataRow = node(data, 'rank', context);
      if (dataRow.error) return dataRow;
      const tracks = rankTrackRows(dataRow);
      if (!tracks) return failure('INVALID_RESPONSE');
      const rows = (dataRow.rank || []).slice(0, 1000);
      const counts = new Map(rows.map(row => [row.track.mid, row.listenCnt]));
      const songs = recentSongs(rows, 1000, value => track(value, { apiVersion: 2 }));
      if (rows.length && !songs.length) return failure('INVALID_RESPONSE');
      const records = songs.map(song => ({ song, playCount: counts.get(song.id) }));
      if (!state.withDates) return { result: records };
      const dates = node(data, 'dates', context);
      if (dates.error) return dates;
      const availableDates = rankDates(dates, state.period);
      if (!availableDates) return failure('INVALID_RESPONSE');
      const date = state.date || availableDates[0];
      if (!availableDates.includes(date)) return failure('UNAVAILABLE');
      return { result: { records, date, availableDates } };
    }
    if (state.stage === 'listening-report') return listeningReport(state, key => node(data, key, context));
    if (state.stage === 'catalog-discovery') return discoveryResult(state.action, key => node(data, key, context), playlist, chart);
    if (state.stage === 'wiki-detail') {
      if (data.track_info?.mid !== state.trackId || !positiveId(data.track_info.id)) return failure('NOT_FOUND');
      const frame = batch(wikiModules(Number(data.track_info.id)), { stage: 'song-wiki', trackId: state.trackId,
        attributes: wikiAttributes(data.info, text) }, context, false);
      if (frame.request) frame.request.errorResponse = true;
      return frame;
    }
    if (state.stage === 'song-wiki') return songWiki(state, key => node(data, key, context), v => track(v, context), image, text);
    if (state.stage === 'similar-seeds') {
      const seedInfo = node(data, 'seedInfo', context);
      if (seedInfo.error) return seedInfo;
      if (!Array.isArray(seedInfo.tracks)) return failure('INVALID_RESPONSE');
      const seeds = seedInfo.tracks.filter(v => state.selected.includes(v?.mid) && positiveId(v.id)).map(v => Number(v.id));
      if (!seeds.length) return failure('NOT_FOUND');
      const page = 1 + Math.floor(state.recent.length / 10);
      return recommendationRequest({ radar: radarModule(seeds, page) }, { stage: 'similar-radar', seeds, exclude: state.seeds.concat(state.recent), page }, context);
    }
    if (state.stage === 'similar-radar') {
      const radar = node(data, 'radar', context);
      if (radar.error) return radar;
      if (!Array.isArray(radar.VecSongs) || !Array.isArray(radar.BaseSongIds)) return failure('INVALID_RESPONSE');
      if (!radar.BaseSongIds.some(id => state.seeds.includes(Number(id)))) return failure('UNAVAILABLE');
      const tracks = distinctTracks(radar.VecSongs, v => track(v?.Track, context), 10, state.exclude);
      if (!tracks.length && !state.retry && radar.HasMore === true) {
        return recommendationRequest({ radar: radarModule(state.seeds, state.page + 1) }, { ...state, retry: true }, context);
      }
      return tracks.length ? { result: { tracks } } : failure('UNAVAILABLE');
    }
    if (state.stage === 'recent-songs') {
      const error = statusError(statusCode(data.code), context); if (error) return error;
      const rows = data.data?.songList;
      return Array.isArray(rows) ? { result: recentSongs(rows, state.limit, raw => track(raw, { apiVersion: 2 })) } : failure('INVALID_RESPONSE');
    }
    if (state.stage === 'history-track') {
      const song = data.track_info;
      if (song?.mid !== state.trackId || !positiveId(song.id)) return failure('INVALID_RESPONSE');
      state.numericSongId = positiveId(song.id);
      state.webType = song.type === 0 ? 3 : 1;
      const entry = { id: state.numericSongId, type: 2, lastTime: state.endedAt,
        listenCnt: 1, auxillaryID: positiveId(song.album?.id) || '0' };
      state.stage = 'history-cloud';
      const cloud = request('history', 'music.musicasset.PlayRecentlyWrite', 'ReportPlayRecentlyInfo', { data: [entry] },
        state, context, false);
      if (cloud.request) cloud.request.errorResponse = true;
      return cloud;
    }
    if (state.stage === 'app-login-qr') {
      if (operation !== 'feature.invoke' || !qrCodeId(data.qrcodeID) || typeof data.qrcode !== 'string') return failure('INVALID_RESPONSE');
      const imageBase64 = data.qrcode.replace(/^data:image\/png;base64,/, '');
      if (imageBase64.length > 48 * 1024 || imageBase64.length % 4 !== 0 ||
          !/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(imageBase64)) return failure('INVALID_RESPONSE');
      return { result: { hostEffect: { type: 'sdk.call', parameters: {
        name: APP_LOGIN_SDK, arguments: { qrcodeId: data.qrcodeID, imageBase64: imageBase64 }
      } }, continuation: { action: 'appQrLogin', qrcodeId: data.qrcodeID,
        expiresAt: Date.now() + APP_LOGIN_TTL_MS, sessionTag: state.sessionTag } } };
    }
    if (state.stage === 'app-login-exchange') {
      if (operation !== 'feature.invoke') return failure('INVALID_RESPONSE');
      if (data.code !== undefined) { const error = statusError(statusCode(data.code), context); if (error) return error; }
      const numericId = ownerUin(data.musicid);
      const id = data.str_musicid || numericId;
      if (id !== state.approvedMusicId || numericId && numericId !== id || !musicToken(data.musickey)) return failure('INVALID_RESPONSE');
      const suppliedType = data.loginType ?? data.login_type;
      const loginType = suppliedType === undefined ? (data.musickey.startsWith('W_X') ? 1 : 2) : statusCode(suppliedType);
      if (![1, 2, 6].includes(loginType)) return failure('INVALID_RESPONSE');
      const credential = { musicId: id, musicKey: data.musickey, loginType: loginType };
      return profile({ stage: 'app-login-profile', appCredential: credential, previousSessionTag: state.sessionTag,
        protocolStorage: state.protocolStorage }, appLoginContext(context, credential));
    }
    if (state.stage === 'suggestions') {
      const types = { song: 'track', singer: 'artist', album: 'album' };
      const groups = Object.entries(types).filter(function ([key]) { return Array.isArray(data[key]?.itemlist); })
        .map(function ([key, type]) { return [type, data[key].itemlist]; });
      return groups.length ? suggestions(groups, 20) : fallbackSuggestions(state, context);
    }
    if (state.stage === 'suggestions-fallback') {
      const rows = data.body?.item_song;
      return Array.isArray(rows) ? suggestions([['track', rows]], 5) : failure('INVALID_RESPONSE');
    }
    if (state.stage === 'search') {
      const desktop = state.searchTransport === 'desktop';
      const key = (desktop ? { track: 'song', artist: 'singer', album: 'album', playlist: 'songlist' } :
        { track: 'item_song', artist: 'singer', album: 'item_album', playlist: 'item_songlist' })[state.type];
      const bucket = (data.body || {})[key];
      const rows = desktop ? bucket && bucket.list : bucket;
      if (!Array.isArray(rows)) return searchFallback(state, context) || failure('INVALID_RESPONSE');
      const total = statusCode((data.meta || {}).sum);
      // The website requires login but can return a success-shaped empty body
      // instead of an auth code. Corroborate it through one anonymous Lite route.
      if (rows.length === 0 && total === 0 && state.searchOffset === 0) {
        const fallback = searchFallback(state, context);
        if (fallback) return fallback;
      }
      const convert = { track: function (value) { return track(value, context); }, artist: artist, album: album, playlist: playlist }[state.type];
      const items = state.searchItems || [];
      const start = Math.floor(state.searchOffset / state.fetchSize) * state.fetchSize;
      let consumed = Math.min(state.searchOffset - start, rows.length);
      while (consumed < rows.length && items.length < state.limit) {
        const parsed = convert(rows[consumed++]);
        if (parsed) items.push(state.typed ? item(state.type, parsed) : parsed);
      }
      const next = start + consumed;
      const morePages = rows.length >= state.fetchSize && (total === null || total > start + rows.length);
      const hasMore = consumed < rows.length || morePages;
      const hops = state.searchHops || 1;
      if (items.length < state.limit && consumed === rows.length && morePages && hops < 4) {
        return searchRequest(Object.assign({}, state, { searchItems: items, searchOffset: start + state.fetchSize, searchHops: hops + 1 }), context);
      }
      if (!items.length && hasMore) return failure('UNAVAILABLE');
      const result = { items: items, hasMore: hasMore };
      if (hasMore) result.nextCursor = String(next);
      return finish(result, state);
    }
    if (state.stage === 'personal-playlist') return personalPlaylistResult(data, state, context);
    if (state.stage === 'daily-shelf') {
      const shelf = node(data, 'shelf', context);
      if (shelf.error) return shelf;
      const { daily } = dailyCardAndPlaylists(shelf, 0, playlist);
      if (!daily) return failure('UNAVAILABLE');
      return recommendationRequest({ daily: moduleCall('music.srfDissInfo.DissInfo', 'CgiGetDiss',
        { disstid: Number(daily.id), dirid: 0, song_begin: 0, song_num: 30, tag: 1 }) },
        { stage: 'daily-tracks', playlistId: String(daily.id) }, context);
    }
    if (state.stage === 'daily-tracks') {
      const detail = node(data, 'daily', context);
      if (detail.error) return detail;
      if (!Array.isArray(detail.songlist) || detail.dirinfo?.id != null && String(detail.dirinfo.id) !== state.playlistId) {
        return failure('INVALID_RESPONSE');
      }
      const tracks = distinctTracks(detail.songlist, row => track(row, context), 30);
      return tracks.length ? { result: { title: '每日30首', creatorName: 'QQ 音乐', tracks } } : failure('UNAVAILABLE');
    }
    if (state.stage === 'personal-radio') {
      const radio = node(data, 'radio', context);
      if (radio.error) return radio;
      if (!Array.isArray(radio.tracks) || radio.id != null && Number(radio.id) !== 99) return failure('INVALID_RESPONSE');
      const tracks = distinctTracks(radio.tracks, row => track(row, context), 10, state.recent);
      if (!tracks.length && state.recent.length && radio.tracks.length && !state.retry) {
        return radioRequest({ recentTrackIds: state.recent }, context, true);
      }
      return tracks.length ? { result: { tracks } } : failure('UNAVAILABLE');
    }
    if (state.stage === 'feed') {
      let sections = []; const errors = [];
      if (state.feedKind === 'home' && state.sessionTag) {
        const shelf = node(data, 'shelf', context), station = node(data, 'radio', context);
        const hasRank = key => rankTrackRows(node(data, key, context))?.some(row => mid(row.mid) && (row.title || row.name));
        const ranks = { week: hasRank('weekRank'), month: state.rankMonth === previousRankMonth(data.ts) && hasRank('monthRank') ? state.rankMonth : '' };
        const { daily, playlists, personal } = dailyCardAndPlaylists(shelf, state.limit, playlist, personalPlaylistOwner(context), ranks);
        const radio = station.id == null || Number(station.id) === 99
          ? distinctTracks(station.tracks, row => track(row, context), state.limit) : [];
        const history = node(data, 'recent', context);
        const recent = statusCode(history.code) === 0 && Array.isArray(history.data?.songList)
          ? track(history.data.songList[0]?.track, context) : null;
        // The shelf can silently serve anonymous playlists; its daily list and station 99 require a user.
        sections = personalHomeSections(daily, radio, daily || radio.length ? playlists : [], recent, image, personal, accountHomeCards(data, context));
      }
      const categories = state.feedKind === 'discover' ? [{ id: '3317', title: '官方歌单' }, { id: 'charts', title: '排行榜' }, { id: 'tracks', title: '新歌' }, { id: 'albums', title: '新碟' }] : [];
      if (state.feedKind === 'discover') categories.push({ id: 'radio', title: '电台' });
      if (state.categoryId === 'radio') {
        const stations = node(data, 'stations', context);
        if (stations.error) return stations;
        sections = radioSections(stations.radio_list, image, !requireAuth(context));
        if (!sections) return failure('INVALID_RESPONSE');
      }
      const categoryData = node(data, 'categories', context);
      if (state.feedKind === 'discover' && !categoryData.error) (categoryData.category || []).forEach(function (group) { (group.items || []).forEach(function (value) { if (!categories.some(function (entry) { return entry.id === String(value.item_id); })) categories.push({ id: String(value.item_id), title: text(value.item_name) }); }); });
      let more = false;
      function section(key, title, layout, rows, convert, type) {
        const items = rows.map(function (value) { const parsed = convert(value); return parsed && item(type, parsed); }).filter(Boolean);
        if (items.length) sections.push({ id: key, title: title, layout: layout, items: items });
      }
      ['recommend', 'songs', 'albums', 'charts', 'category'].forEach(function (key) {
        if (!data[key]) return;
        const value = node(data, key, context); if (value.error) { errors.push(value); return; }
        if (key === 'recommend' && !sections.some(value => value.id === 'taste-playlists')) { section(key, '歌单推荐', state.feedKind === 'home' && !sections.length ? 'hero' : 'playlists', (value.List || []).map(function (entry) { return ((entry.Playlist || {}).basic); }).filter(Boolean), playlist, 'playlist'); more = more || value.HasMore === true; }
        if (key === 'songs') { const rows = value.songlist || []; section(key, '新歌', 'tracks', rows.slice(state.offset, state.offset + state.limit), function (song) { return track(song, context); }, 'track'); more = more || state.offset + state.limit < rows.length; }
        if (key === 'albums') { section(key, '新碟', 'albums', value.albums || [], album, 'album'); more = more || state.offset + state.limit < Number(value.total); }
        if (key === 'charts') { const rows = []; (value.group || []).forEach(function (group) { rows.push.apply(rows, group.toplist || []); }); section(key, '排行榜', 'playlists', rows.slice(state.offset, state.offset + state.limit), chart, 'playlist'); more = more || state.offset + state.limit < rows.length; }
        if (key === 'category') { section(key, (categories.find(function (entry) { return entry.id === state.categoryId; }) || {}).title || '歌单', 'playlists', value.v_playlist || [], playlist, 'playlist'); more = more || state.offset + state.limit < Number(value.total); }
      });
      if (!sections.length && state.feedKind === 'home' && state.sessionTag) {
        return feed({ offset: state.offset, limit: state.limit, publicOnly: true }, context, 'home');
      }
      if (!sections.length && errors.length) return errors[0];
      // Home is a complete recommendation preview; Discover owns catalog pagination.
      const hasMore = state.feedKind === 'discover' && more;
      const result = { sections: sections, categories: categories, hasMore: hasMore };
      if (hasMore) result.nextCursor = String(state.offset + state.limit);
      return finish(result, state);
    }
    if (state.stage === 'detail') { const result = track(data.track_info, context); return result && result.trackId === state.trackId ? finish(result, state) : failure('NOT_FOUND'); }
    if (state.stage === 'batch-tracks') {
      if (!Array.isArray(data.tracks)) return failure('INVALID_RESPONSE');
      const byId = new Map();
      for (const row of data.tracks) {
        const projected = track(row, context);
        if (projected) byId.set(projected.trackId, projected);
      }
      return { result: state.ids.map(id => byId.get(id)).filter(Boolean) };
    }
    if (state.stage === 'link-detail') {
      if (state.type === 'artist') {
        const artist = data.songList?.[0]?.songInfo?.singer?.find(s => String(s?.id) === state.id && s.mid === data.singerMid);
        return mid(artist?.mid) ? linkResult('artist', artist.mid) : { result: null };
      }
      const row = state.type === 'track' ? data.track_info : data.basicInfo;
      const id = state.type === 'track' ? row?.id : row?.albumID;
      const result = state.type === 'track' ? row?.mid : row?.albumMid;
      return String(id) === state.id && mid(result) ? linkResult(state.type, result) : { result: null };
    }
    if (state.stage === 'like-detail') {
      const favorite = node(data, 'favorite', context), tracks = node(data, 'tracks', context);
      if (favorite.error || tracks.error) return favorite.error ? favorite : tracks;
      const info = favorite.dirinfo, playlistId = positiveId(info?.id);
      if (statusCode(favorite.code) !== 0 || !playlistId || statusCode(info.dirid) !== 201 ||
          info.owndir !== undefined && statusCode(info.owndir) !== 1 ||
          info.encrypt_uin && context.account?.userId && context.account.userId !== 'enc:' + info.encrypt_uin ||
          [favorite.login_uin, info.host_uin].some(value => value != null && value !== '' && statusCode(value) !== 0 &&
            ownerUin(value) !== account(context).uin)) {
        return failure('INVALID_RESPONSE');
      }
      return writeSongs({ ...state, playlistId, dirId: 201 }, context, tracks.tracks, state.liked);
    }
    if (state.stage === 'lyrics-detail' || state.stage === 'playback-detail' || state.stage === 'playback-qualities') {
      const song = state.playbackCatalog ? (Array.isArray(data.tracks) && data.tracks.find(function (track) { return object(track) && track.mid === state.trackId; })) : data.track_info;
      if (!song && state.playbackCatalog && !state.appPlayback) return playbackCatalogFallback(state, context);
      if (!song || song.mid !== state.trackId) return failure('NOT_FOUND');
      if (state.stage === 'lyrics-detail') {
        const param = { songMID: song.mid, songID: song.id, qrc_t: 0, trans: 1, roma: 1, crypt: 0 };
        return batch({
          lyric: moduleCall('music.musichallSong.PlayLyricInfo', 'GetPlayLyricInfo', { ...param, qrc: 0 }),
          words: moduleCall('music.musichallSong.PlayLyricInfo', 'GetPlayLyricInfo', { ...param, qrc: 1 })
        }, { stage: 'lyrics', trackId: song.mid, songId: song.id, guid: state.guid }, context, false);
      }
      if (state.stage === 'playback-qualities') return finish(playbackQualities(object(song.file) ? song.file : {}, state.playbackCatalog), state);
      return playbackRequest(song, state, context);
    }
    if (state.stage === 'lyrics') {
      const line = node(data, 'lyric', context);
      if (line.error) return line;
      if (line.songID != null && String(line.songID) !== String(state.songId)) return failure('INVALID_RESPONSE');
      const lyric = decodeBase64(line.lyric);
      if (!lyric) return { result: null };
      const words = node(data, 'words', context);
      const wordsMatch = String(words.songID) === String(state.songId) && Number(words.qrc_t) > 0 && encodedLyric(words.lyric);
      return lyricFrame(lyric, decodeBase64(line.trans), wordsMatch ? words.lyric : null, line.roma, state);
    }
    if (state.stage === 'playback') return resource(data, state, context);
    if (state.stage === 'playback-cdn') {
      if (data.retcode !== undefined && statusCode(data.retcode) !== 0) return failure('UNAVAILABLE');
      const resolved = resource(Object.assign({}, state.playbackData, { sip: data.sip }), state, context);
      return state.alternate && resolved.result ? { result: state.alternate } : resolved;
    }
    if (state.stage === 'playlist.get' || state.stage === 'playlist.tracks') {
      if (Number(data.code)) return failure('UNAVAILABLE');
      if (state.stage === 'playlist.get') {
        const result = state.chart ? chart(data.data) : playlist(data.dirinfo);
        if (!result || result.playlistId !== state.playlistId) return failure('NOT_FOUND');
        const rows = state.chart ? data.songInfoList : data.songlist;
        const total = statusCode(state.chart ? data.data?.totalNum : data.total_song_num);
        if (result.trackCount === undefined && total !== null && total >= 0) result.trackCount = total;
        if (!Number(data.hasmore)) attachSnapshot(result, rows, total, state.metadataLimit, context);
        if (!state.chart) result.supportsComments = true;
        if (!state.chart && Number(data.dirinfo.owndir) === 1 && !requireAuth(context)) return beginOwnerProof({
          ownerPurpose: 'read', playlistId: state.playlistId, readonlyPlaylist: result, metadata: data.dirinfo, guid: state.guid,
        }, context);
        return finish(result, state);
      }
      const returnedId = state.chart ? data.data?.topId : data.dirinfo?.id;
      const expectedId = state.chart ? state.playlistId.slice('chart:'.length) : state.playlistId;
      if (returnedId != null && positiveId(returnedId) !== expectedId) return failure('INVALID_RESPONSE');
      const rows = state.chart ? data.songInfoList : data.songlist;
      if (!Array.isArray(rows)) return failure('INVALID_RESPONSE');
      return paged(rows.map(function (value) { return track(value, context); }).filter(Boolean), state, state.chart ? (data.data || {}).totalNum : data.total_song_num, undefined, rows.length);
    }
    if (state.stage === 'album.get') {
      const info = state.metadataLimit ? node(data, 'album', context) : data;
      if (info.error) return info;
      const result = album(Object.assign({}, info.basicInfo, { singer: (info.singer || {}).singerList || [] }));
      if (!result || result.albumId !== state.id) return failure('NOT_FOUND');
      result.supportsComments = Boolean(positiveId(info.basicInfo.albumID));
      const total = albumTrackCount(info);
      if (result.trackCount === undefined && total !== null) result.trackCount = total;
      if (state.metadataLimit) {
        const songs = node(data, 'albumTracks', context);
        if (songs.albumMid === state.id && (songs.curBegin == null || songs.curBegin === 0)) {
          const count = albumTrackCount(songs);
          if (result.trackCount === undefined && count !== null) result.trackCount = count;
          attachSnapshot(result, Array.isArray(songs.songList) && songs.songList.map(row => row?.songInfo), count, state.metadataLimit, context);
        }
        return finish(result, state);
      }
      if (result.trackCount !== undefined) return finish(result, state);
      const countRequest = request('albumTracks', 'music.musichallAlbum.AlbumSongList', 'GetAlbumSongList',
        { albumid: 0, albumMid: state.id, begin: 0, num: 1, order: 2 },
        Object.assign({}, state, { stage: 'album.tracks', albumMetadata: result }), context, false);
      if (!countRequest.request) return finish(result, state);
      countRequest.request.errorResponse = true;
      return countRequest;
    }
    if (state.stage === 'album.tracks' && state.albumMetadata) {
      const total = albumTrackCount(data);
      if (total !== null && (data.albumMid === undefined || data.albumMid === state.id)) state.albumMetadata.trackCount = total;
      return finish(state.albumMetadata, state);
    }
    if (state.stage === 'artist.get') {
      const info = node(data, 'artist', context);
      if (info.error) return info;
      const result = (Array.isArray(info.singer_list) ? info.singer_list : []).map(artist).find(value => value?.artistId === state.id);
      if (result) for (const [module, field, key] of [['artistTracks', 'totalNum', 'trackCount'], ['artistAlbums', 'total', 'albumCount'], ['videos', 'total', 'musicVideoCount']]) {
        const dataRow = node(data, module, context);
        const count = statusCode(dataRow[field]);
        if (count !== null && count >= 0 && count <= 2147483647 && (!dataRow.singerMid || dataRow.singerMid === state.id)) result[key] = count;
      }
      return result ? finish(result, state) : failure('NOT_FOUND');
    }
    if (state.stage === 'album.tracks' || state.stage === 'artist.tracks') {
      const returnedMid = state.stage === 'album.tracks' ? data.albumMid : data.singerMid;
      if (returnedMid != null && returnedMid !== state.id || !Array.isArray(data.songList)) return failure('INVALID_RESPONSE');
      return paged(data.songList.map(function (entry) { return track(entry.songInfo, context); }).filter(Boolean), state, data.totalNum, undefined, data.songList.length);
    }
    if (state.stage === 'artist.albums') {
      if (data.singerMid != null && data.singerMid !== state.id || !Array.isArray(data.albumList)) return failure('INVALID_RESPONSE');
      return paged(data.albumList.map(album).filter(Boolean), state, data.total, undefined, data.albumList.length);
    }
    if (state.stage === 'account' || state.stage === 'liked-profile') {
      const owner = profileOwner(data, context, state);
      if (!owner || !validNickname(data.creator?.nick)) return failure('INVALID_RESPONSE');
      if (state.stage === 'account') {
        const profile = { accountId: 'enc:' + owner.encryptedUin, displayName: text(data.creator.nick), avatarUrl: image(data.creator.headpic) };
        const membership = request('membership', 'userInfo.VipQueryServer', 'SRFVipQuery_V2', { uin_list: [owner.uin] },
          Object.assign({}, state, { stage: 'account-membership', profile }), context, false);
        if (!membership.request) return finish(profile, state);
        membership.request.errorResponse = true;
        return membership;
      }
      const favorite = profileFavorite(data);
      if (!favorite) return failure('INVALID_RESPONSE');
      const metadata = state.metadataOnly;
      return request('playlist', 'music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {
        disstid: Number(favorite.id), userinfo: 1, tag: 1, orderlist: 1, onlysonglist: 0, enc_host_uin: '', ctx: 1,
        song_begin: metadata ? 0 : state.offset, song_num: metadata ? (state.metadataLimit ? snapshotPageSize : 1) : state.limit
      }, Object.assign(state, { stage: metadata ? 'liked-metadata' : 'liked-tracks', playlistId: favorite.id,
        owner, creatorName: text(data.creator.nick), favoriteTitle: favorite.title, favoriteArtwork: favorite.artworkUrl }), context, false);
    }
    if (state.stage === 'liked-metadata' || state.stage === 'liked-tracks') {
      if (Number(data.code)) return failure('UNAVAILABLE');
      const info = data.dirinfo;
      if (!object(info) || positiveId(info.id) !== state.playlistId ||
          info.dirid != null && statusCode(info.dirid) !== 201 || !ownerFieldsMatch(info, state.owner)) return failure('INVALID_RESPONSE');
      if (state.stage === 'liked-tracks') {
        if (!Array.isArray(data.songlist)) return failure('INVALID_RESPONSE');
        const items = data.songlist.map(value => track(value, context)).filter(Boolean).map(value => item('track', value));
        return paged(items, state, data.total_song_num, undefined, data.songlist.length);
      }
      const result = playlist(Object.assign({}, info, {
        title: text(info.title).trim() || text(info.dissname).trim() || text(info.diss_name).trim() ||
          text(info.dirName).trim() || text(info.name).trim() || state.favoriteTitle.trim(),
      }));
      if (!result || result.playlistId !== state.playlistId) return failure('INVALID_RESPONSE');
      if (!result.artworkUrl) result.artworkUrl = state.favoriteArtwork;
      if (!result.creatorName && state.creatorName) result.creatorName = state.creatorName;
      if (result.trackCount === undefined) {
        const total = statusCode(data.total_song_num);
        if (total !== null && total >= 0) result.trackCount = total;
      }
      if (!Number(data.hasmore)) attachSnapshot(result, data.songlist, statusCode(data.total_song_num), state.metadataLimit, context);
      return finish(result, state);
    }
    if (state.stage === 'library.createdPlaylists') {
      if (!ownerListMatches(data, state.owner)) return failure('UNSUPPORTED');
      const items = state.createdItems || [];
      const start = state.createdOffset === undefined ? state.offset : state.createdOffset;
      const proven = directoryProof(data, state.owner, start);
      let consumed = 0;
      // System directories do not consume visible slots, but do advance the server cursor.
      while (consumed < data.disslist.length && items.length < state.limit) {
        const value = data.disslist[consumed++];
        if (!editableDirectory(value?.dirid ?? value?.dirId) || !positiveId(value.tid)) continue;
        const parsed = playlist(value, Boolean(proven && proven[String(value.tid)]));
        if (parsed) items.push(item('playlist', parsed));
      }
      const next = start + consumed;
      if (!Number.isSafeInteger(next) || next > 2147483647) return failure('INVALID_RESPONSE');
      const total = Number(data.totoal ?? data.total);
      const hasMore = consumed < data.disslist.length || (Number.isSafeInteger(total) && total > next);
      const hops = state.createdHops || 1;
      if (items.length < state.limit && hasMore && consumed === data.disslist.length && consumed > 0 && hops < 3) {
        return cgi('/rsc/fcgi-bin/fcg_user_created_diss', { hostuin: account(context).uin, sin: next, size: Math.max(30, state.limit - items.length + 10) },
          Object.assign({}, state, { createdItems: items, createdOffset: next, createdHops: hops + 1 }), context);
      }
      if (!items.length && hasMore) return failure('INVALID_RESPONSE');
      const result = { items: items, hasMore: hasMore };
      if (hasMore) result.nextCursor = String(next);
      return finish(result, state);
    }
    if (state.stage === 'library.savedPlaylists' || state.stage === 'library.savedAlbums') {
      const isAlbum = state.stage === 'library.savedAlbums'; const rows = isAlbum ? data.albumlist : data.cdlist;
      if (!Array.isArray(rows)) return failure('INVALID_RESPONSE');
      return paged(rows.map(isAlbum ? album : playlist).filter(Boolean).map(function (value) { return item(isAlbum ? 'album' : 'playlist', value); }), state, isAlbum ? data.totalalbum : data.totaldiss, undefined, rows.length);
    }
    if (state.stage === 'library.followedArtists') {
      if (!Array.isArray(data.List)) return failure('INVALID_RESPONSE');
      return paged(data.List.map(artist).filter(Boolean).map(function (value) { return item('artist', value); }), state, data.Total, data.HasMore === true, data.List.length);
    }
    if (state.stage === 'saved-tracks') {
      const flags = data.m_fan;
      if (!object(flags) || Object.keys(flags).length !== state.ids.length || Object.keys(flags).some(function (id) { return state.ids.indexOf(id) < 0; })) return failure('INVALID_RESPONSE');
      if (state.ids.some(function (id) { return !Object.hasOwn(flags, id) || [true, false, 0, 1, '0', '1'].indexOf(flags[id]) < 0; })) return failure('INVALID_RESPONSE');
      return finish({ items: state.ids.map(function (id) { return { trackId: id, liked: flags[id] === true || flags[id] === 1 || flags[id] === '1' }; }) }, state);
    }
    if (state.stage === 'saved') {
      const flags = state.type === 'artist' ? data.map_singer_status : data.m_fan;
      if (!flags || !Object.hasOwn(flags, state.id)) return failure('INVALID_RESPONSE');
      const flag = flags[state.id];
      if ([true, false, 0, 1, '0', '1'].indexOf(flag) < 0) return failure('INVALID_RESPONSE');
      return finish(flag === true || flag === 1 || flag === '1', state);
    }
    if (['created', 'mutation', 'order-ack'].includes(state.stage)) {
      const error = writeError(data, context);
      if (error) return error;
    }
    if (state.stage === 'created') {
      const result = data.result;
      if (!object(result)) return failure('INVALID_RESPONSE');
      if (data.retCode === undefined && (Object.keys(data).length !== 1 ||
          Object.keys(result).some(key => key !== 'tid' && key !== 'dirId'))) return failure('INVALID_RESPONSE');
      const id = positiveId(result.tid);
      return id && editableDirectory(result.dirId) ? finish({ playlistId: id, title: text(result.dirName).trim() || state.title,
        artworkUrl: image(result.dirPicUrl), description: typeof result.dirDesc === 'string' ? text(result.dirDesc) : state.description,
        trackCount: 0 }, state) : failure('INVALID_RESPONSE');
    }
    if (state.stage === 'owner-profile') {
      const owner = profileOwner(data, context, state);
      if (!owner) return state.ownerPurpose === 'read' ? finish(state.readonlyPlaylist, state) : failure('UNSUPPORTED');
      const next = Object.assign({}, state, { owner: owner });
      if (state.ownerPurpose === 'library') return cgi('/rsc/fcgi-bin/fcg_user_created_diss', {
        hostuin: owner.uin, sin: state.offset, size: Math.max(30, state.limit + 10),
      }, Object.assign(next, { stage: 'library.createdPlaylists' }), context);
      return ownerList(next, context);
    }
    if (state.stage === 'owner-list' || state.stage === 'owner-complete') {
      const full = state.stage === 'owner-complete';
      const params = state.params, op = state.mutation;
      const partial = !full && data.disslist?.length && statusCode(data.totoal ?? data.total) > data.disslist.length &&
        directoryProof(data, state.owner, 0);
      if (partial) {
        return batch({
          directories: moduleCall('music.musicasset.PlaylistBaseRead', 'GetPlaylistByUin', { uin: state.owner.uin, bWithoutStatus: false }),
          ...playlistReads(op, state.playlistId, params),
        }, { ...state, stage: 'owner-complete', partial }, context, false);
      }
      const directories = full ? node(data, 'directories', context) : data;
      if (directories.error && state.ownerPurpose !== 'read') return directories;
      const proven = full ? completeOwnerProof(directories, state.owner, state.partial) : directoryProof(directories, state.owner);
      const proof = proven && proven[state.playlistId];
      if (!proof) return state.ownerPurpose === 'read' ? finish(state.readonlyPlaylist, state) : failure('UNSUPPORTED');
      if (state.ownerPurpose === 'read') {
        if (!ownerFieldsMatch(state.metadata, state.owner) || positiveId(state.metadata.dirid) !== String(proof.dirId)) return finish(state.readonlyPlaylist, state);
        return finish(Object.assign({}, state.readonlyPlaylist, { editableActions: EDIT_ACTIONS.slice() }), state);
      }
      const next = { guid: state.guid, sessionTag: state.sessionTag, owner: state.owner, dirId: proof.dirId, playlistId: state.playlistId, params: params, mutation: op };
      if (op === 'playlist.delete') return request('mutation', 'music.musicasset.PlaylistBaseWrite', 'DelPlaylist', { dirId: proof.dirId },
        Object.assign(next, { stage: 'mutation', allowEmpty: true, mutationSchema: 'zero-result' }), context, false);
      next.stage = op === 'playlist.reorderTracks' ? 'order-membership' : op === 'playlist.update' ? 'owned-update-detail' : 'playlist-song-details';
      if (!full) return batch(playlistReads(op, state.playlistId, params), next, context, false);
      state = next;
    }
    if (state.stage === 'order-membership') {
      const ids = state.params.trackIds, members = new Map();
      for (let offset = 0; offset < ids.length; offset += 100) {
        const page = node(data, 'order' + offset, context);
        if (page.error) return page;
        const info = page.dirinfo;
        if (statusCode(page.code) !== 0 || String(info?.id) !== state.playlistId || Number(info.dirid) !== state.dirId ||
            !ownerFieldsMatch(info, state.owner) || Number(page.total_song_num) !== ids.length ||
            !Array.isArray(page.songlist) || page.songlist.length !== Math.min(100, ids.length - offset)) return failure('UNAVAILABLE');
        for (const song of page.songlist) {
          const pair = songPair(song);
          if (!pair || members.has(song.mid)) return failure('INVALID_RESPONSE');
          members.set(song.mid, pair);
        }
      }
      const pairs = [];
      for (const id of ids) {
        if (!members.has(id)) return failure('UNAVAILABLE');
        pairs.push(members.get(id));
        members.delete(id);
      }
      return request('mutation', 'music.musicasset.PlaylistDetailWrite', 'SeqSonglist',
        { dirId: state.dirId, tid: Number(state.playlistId), v_songPair: pairs }, { stage: 'order-ack', sessionTag: state.sessionTag }, context, false);
    }
    if (state.stage === 'order-ack') {
      return statusCode(data.retCode) === 0 ? { result: true } : failure('UNAVAILABLE');
    }
    if (state.stage === 'owned-update-detail') {
      const detail = node(data, 'playlist', context);
      if (detail.error) return detail;
      const info = detail.dirinfo;
      if (detail.code !== undefined && statusCode(detail.code) !== 0 || !object(info) || positiveId(info.id) !== state.playlistId ||
          positiveId(info.dirid) !== String(state.dirId) || !ownerFieldsMatch(info, state.owner)) return failure('UNSUPPORTED');
      const params = state.params;
      const visibility = statusCode(info.dir_show === undefined ? info.show : info.dir_show);
      if (typeof info.title !== 'string' || !info.title || typeof info.desc !== 'string' ||
          typeof info.picurl !== 'string' || typeof info.picurl2 !== 'string' || !Array.isArray(info.vec_tagid) ||
          info.vec_tagid.some(function (tag) { return !positiveId(tag); }) || [0, 1, 2].indexOf(visibility) < 0) return failure('INVALID_RESPONSE');
      return request('mutation', 'music.musicasset.PlaylistBaseWrite', 'EditPlaylist', {
        dirId: state.dirId, mask: 95, dirNewName: params.title === undefined ? info.title : String(params.title).trim(),
        dirNewDesc: params.description === undefined ? info.desc || '' : String(params.description), dirNewPicUrl: info.picurl || '',
        dirNewPicUrl2: info.picurl2, dirNewtaglist: info.vec_tagid.join(','), dirShow: visibility,
      }, { stage: 'mutation', allowEmpty: true, mutationSchema: 'code-only', dirId: state.dirId, playlistId: state.playlistId,
        guid: state.guid, sessionTag: state.sessionTag }, context, false);
    }
    if (state.stage === 'playlist-song-details') {
      const result = node(data, 'tracks', context);
      if (result.error) return result;
      return writeSongs({ ...state, trackIds: state.params.trackIds }, context, result.tracks, state.mutation === 'playlist.addTracks');
    }
    if (state.stage === 'mutation') {
      const error = state.dirId ? playlistReceipt(data, state) : collectionReceipt(data, state);
      // A successful QQ child status can carry a newer acknowledgement shape.
      // Confirm the requested state by reading its canonical flag before reporting success.
      if (error?.error === 'INVALID_RESPONSE' && data.retCode === undefined && operation === 'track.like' && mid(state.verifyTrackId)) {
        return request('liked', 'music.musicasset.SongFavRead', 'IsSongFanByMid', { v_songMid: [state.verifyTrackId] },
          { stage: 'like-verified', trackId: state.verifyTrackId, expectedLiked: state.expectedLiked,
            guid: state.guid, sessionTag: state.sessionTag }, context, false);
      }
      return error || finish(true, state);
    }
    if (state.stage === 'like-verified') {
      const flags = data.m_fan;
      if (!object(flags) || !Object.hasOwn(flags, state.trackId)) return failure('INVALID_RESPONSE');
      const flag = flags[state.trackId];
      if ([true, false, 0, 1, '0', '1'].indexOf(flag) < 0) return failure('INVALID_RESPONSE');
      const liked = flag === true || flag === 1 || flag === '1';
      return liked === state.expectedLiked ? finish(true, state) : failure('UNAVAILABLE');
    }
    return failure('INVALID_RESPONSE');
  };
  globalThis.sourcePlugin = Object.freeze(operations);
})();
