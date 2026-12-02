// SPDX-License-Identifier: GPL-3.0-only
import { encodeRequest, decodeHostResponse, utf8Bytes } from './transport.js';
import { androidSession, encodeAndroidRequest, storedAndroidSession } from './android-transport.js';
import { sha1 } from '@noble/hashes/legacy.js';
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
  function directoryProof(data, owner) {
    if (!ownerListMatches(data, owner) || statusCode(data.totoal) !== data.disslist.length) return null;
    const byId = Object.create(null), allIds = Object.create(null), byDirectory = Object.create(null);
    for (const row of data.disslist) {
      if (!object(row) || !ownerFieldsMatch(row, owner)) return null;
      const directory = positiveId(row.dirid), id = positiveId(row.tid);
      if (!directory || !id || allIds[id] || byDirectory[directory]) return null;
      allIds[id] = true;
      byDirectory[directory] = id;
      if (editableDirectory(directory)) byId[id] = { dirId: Number(directory), row: row };
    }
    return byId;
  }
  function ownerList(state, context) {
    return cgi('/rsc/fcgi-bin/fcg_user_created_diss', { hostuin: state.owner.uin, sin: 0, size: 1000 },
      Object.assign({}, state, { stage: 'owner-list' }), context);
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
    hires: { prefix: 'RS01', extension: '.flac', mimeType: 'audio/flac', sizeKey: 'size_hires' }
  };
  const STANDARD_AAC = [{ prefix: 'C400', sizeKey: 'size_96aac' }, { prefix: 'C200', sizeKey: 'size_48aac' }];
  function matchesFormat(filename, format) {
    return filename.length > 4 + format.extension.length && filename.slice(0, 4).toUpperCase() === format.prefix && filename.toLowerCase().endsWith(format.extension);
  }
  function trialFilename(filename) {
    return /^O802.*\.ogg$/i.test(filename) || /^RS\d\d/i.test(filename) && !matchesFormat(filename, AUDIO_FORMATS.hires);
  }
  function playbackCatalog(trackId, stage, context, state) {
    if (!mid(trackId)) return failure('NOT_FOUND');
    const param = { ctx: 0, client: 1, types: [0], modify_stamp: [0], mids: [trackId] };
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
      const available = statusCode(file[AUDIO_FORMATS[quality].sizeKey]);
      return available === null || available > 0 || !catalog && quality === 'hires' ||
        quality === 'standard' && STANDARD_AAC.some(function (format) { return statusCode(file[format.sizeKey]) > 0; });
    });
  }
  function playbackRequest(song, state, context) {
    const denied = requireAuth(context); if (denied) return denied;
    const file = object(song.file) ? song.file : {};
    const next = Object.assign({}, state, { stage: 'playback', file, playbackCatalog: false });
    const format = AUDIO_FORMATS[state.quality];
    const mediaMid = mid(file.media_mid) ? file.media_mid : song.mid + song.mid;
    if (state.appPlayback) {
      const credential = appCredential(context);
      if (!credential) return authError(context);
      if (statusCode(file[format.sizeKey]) === 0) return failure('UNAVAILABLE');
      next.requestedFilename = format.prefix + mediaMid + format.extension;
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
      if (state.playbackCatalog && statusCode(file[format.sizeKey]) === 0) return failure('UNAVAILABLE');
      param.filename = [format.prefix + mediaMid + format.extension];
    }
    return request('playback', exact ? 'music.vkey.GetVkey' : 'music.vkey.GetEVkey', exact ? 'UrlGetVkey' : 'GetUrl', param,
      next, context, false);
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
    const quality = Object.keys(AUDIO_FORMATS).find(function (level) { return matchesFormat(filename, AUDIO_FORMATS[level]); });
    const aac = filename.toLowerCase().endsWith('.m4a') && STANDARD_AAC.some(function (format) { return filename.slice(0, 4).toUpperCase() === format.prefix; });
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
    const format = AUDIO_FORMATS[quality];
    const sourceSize = format && mid(mediaMid) && filename.slice(4, filename.lastIndexOf('.')) === mediaMid ? statusCode(state.file[format.sizeKey]) : 0;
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
  const EDIT_ACTIONS = ['update', 'delete', 'addTracks', 'removeTracks'];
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
  function playlist(value, own) {
    if (!value) return null;
    const id = String(value.tid || value.id || value.dissid || '');
    const title = text(value.title || value.dissname || value.diss_name || value.dirName || value.name);
    if (!/^\d{1,16}$/.test(id) || !title) return null;
    const cover = value.cover || {};
    const result = {
      playlistId: id, title: title,
      artworkUrl: image(value.picurl || cover.default_url || cover.medium_url || value.cover_url_medium || value.cover_url_small || value.diss_cover || value.imgurl || value.logo || value.pic || value.albumPic),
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
    return { artistId: id, name: name, artworkUrl: image(basic.singerPic || basic.AvatarUrl) || photo('T001', basic.singer_pmid || id), description: text((value.ex_info || {}).desc || value.description) };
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
  function loginFeature(params, context) {
    const action = params.action;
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
  function playlistRequest(params, stage, context, extra) {
    const state = Object.assign({}, page(params), extra, { stage: stage, playlistId: String(params.playlistId || '') });
    const chartMatch = /^chart:(\d{1,6})$/.exec(state.playlistId);
    if (chartMatch) return request('chart', 'musicToplist.ToplistInfoServer', 'GetDetail', { topid: Number(chartMatch[1]), offset: state.offset, num: state.limit }, Object.assign(state, { chart: true }), context, false);
    if (!/^\d{1,16}$/.test(state.playlistId) || !Number.isSafeInteger(Number(state.playlistId))) return failure('NOT_FOUND');
    return request('playlist', 'music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', { disstid: Number(state.playlistId), userinfo: 1, tag: 1, orderlist: 1, song_begin: state.offset, song_num: stage === 'playlist.get' || stage === 'playlist-own' ? 1 : state.limit, onlysonglist: 0, enc_host_uin: '' }, state, context, false);
  }
  function collection(params, context, save) {
    const denied = requireAuth(context); if (denied) return denied;
    const id = String(params.id || ''); const type = params.type;
    const state = { stage: save ? 'mutation' : 'saved', id: id, type: type, allowEmpty: save, mutationSchema: type === 'album' ? 'zero-result' : 'code-only', sessionTag: save ? sessionTag(context) : undefined };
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
    if (operation === 'library.likedTracks') return profile(Object.assign(state, { stage: 'liked-profile', metadataOnly: params.metadataOnly === true }), context);
    if (operation === 'library.createdPlaylists') return beginOwnerProof(Object.assign(state, { ownerPurpose: 'library' }), context);
    if (operation === 'library.savedPlaylists' || operation === 'library.savedAlbums') return cgi('/fav/fcgi-bin/fcg_get_profile_order_asset.fcg', { ct: 20, cid: 205360956, userid: login.uin, reqtype: operation === 'library.savedPlaylists' ? 3 : 2, sin: state.offset, ein: state.offset + state.limit - (operation === 'library.savedAlbums' ? 1 : 0) }, state, context);
    return request('library', 'music.concern.RelationList', 'GetFollowSingerList', { From: state.offset, Size: state.limit, HostUin: '' }, state, context, false);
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
      if (Object.keys(nodes).length === (kind === 'discover' ? 1 : 0)) return failure('UNSUPPORTED');
    }
    return batch(nodes, state, context, false);
  }
  function mutation(params, context, operation) {
    const denied = requireAuth(context); if (denied) return denied;
    if (operation === 'playlist.create') {
      const title = String(params.title || '').trim(); const desc = String(params.description || '');
      if (!title || title.length > 20 || desc.length > 2000) return failure('UNSUPPORTED');
      if ((params.privacy !== undefined && params.privacy !== false) || (params.type !== undefined && params.type !== 'NORMAL')) return failure('UNSUPPORTED');
      return request('mutation', 'music.musicasset.PlaylistBaseWrite', 'AddPlaylist', { dirName: title, dirDesc: desc, dirPicUrl: '', taglist: '', dirShow: 1 }, { stage: 'created', title: title, description: desc, sessionTag: sessionTag(context) }, context, false);
    }
    if (operation === 'track.like') return detail(params.trackId, 'like-detail', context, { liked: params.liked === true, sessionTag: sessionTag(context) });
    if (!/^\d{1,16}$/.test(String(params.playlistId || ''))) return failure('UNSUPPORTED');
    if (operation === 'playlist.update' && ((params.title !== undefined && (!String(params.title).trim() || String(params.title).trim().length > 20)) || String(params.description || '').length > 2000)) return failure('UNSUPPORTED');
    if (/Tracks$/.test(operation) && (!Array.isArray(params.trackIds) || params.trackIds.length < 1 || params.trackIds.length > 30 || params.trackIds.some(function (id) { return !mid(id); }))) return failure('UNSUPPORTED');
    if (!positiveId(String(params.playlistId))) return failure('UNSUPPORTED');
    return beginOwnerProof({ ownerPurpose: 'mutation', mutation: operation, params: params, playlistId: String(params.playlistId) }, context);
  }
  function searchRequest(state, context) {
    const desktop = state.searchTransport === 'desktop';
    const params = {
      query: state.query, search_type: state.searchType, page_num: Math.floor(state.searchOffset / state.fetchSize) + 1,
      num_per_page: state.fetchSize, searchid: state.searchId,
    };
    if (desktop) params.remoteplace = 'yqq.yqq.yqq';
    else Object.assign(params, { highlight: 0, nqc_flag: 0, page_id: 1, grp: 1 });
    return request('request', 'music.search.SearchCgiService', desktop ? 'DoSearchForQQMusicDesktop' : 'DoSearchForQQMusicLite', params, state, context, !desktop);
  }
  function searchFallback(state, context) {
    const hops = state.searchHops || 1;
    return state.searchTransport === 'desktop' && hops < 4 ? searchRequest(Object.assign({}, state, {
      searchTransport: 'lite', searchHops: hops + 1,
    }), context) : null;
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
  const operations = {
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
      return mid(params.albumId) ? request('album', 'music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', { albumMid: params.albumId }, { stage: 'album.get', id: params.albumId }, context, false) : failure('NOT_FOUND');
    },
    'album.tracks': function (params, context) {
      const state = Object.assign(page(params), { stage: 'album.tracks', id: params.albumId });
      return mid(params.albumId) ? request('albumTracks', 'music.musichallAlbum.AlbumSongList', 'GetAlbumSongList', { albumid: 0, albumMid: params.albumId, begin: state.offset, num: state.limit, order: 2 }, state, context, false) : failure('NOT_FOUND');
    },
    'artist.get': function (params, context) {
      return mid(params.artistId) ? request('artist', 'music.musichallSinger.SingerInfoInter', 'GetSingerDetail', { singer_mids: [params.artistId], ex_singer: 1, wiki_singer: 1, group_singer: 0, pic: 1, photos: 0 }, { stage: 'artist.get', id: params.artistId }, context, false) : failure('NOT_FOUND');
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
      if (params.feature === 'discovery' && params.action === 'searchSuggestions') return searchSuggestions(params.parameters || {});
      return loginFeature(params, context);
    }
  };
  ['library.likedTracks', 'library.createdPlaylists', 'library.savedPlaylists', 'library.savedAlbums', 'library.followedArtists'].forEach(function (operation) {
    operations[operation] = function (params, context) { return library(operation, params, context); };
  });
  ['track.like', 'playlist.create', 'playlist.update', 'playlist.delete', 'playlist.addTracks', 'playlist.removeTracks'].forEach(function (operation) {
    operations[operation] = function (params, context) { return mutation(params, context, operation); };
  });
  operations.onResponse = function (operation, response, state, context) {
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
    if (state.stage === 'app-login-profile') {
      if (operation !== 'feature.invoke' || state.previousSessionTag !== sessionTag(context)) return failure('AUTH_EXPIRED');
      const candidate = appLoginContext(context, state.appCredential);
      const data = readResponse(response, state.key, candidate, false, state.ag1);
      if (data.error) return data;
      const owner = profileOwner(data, candidate, state);
      if (!owner || typeof data.creator.nick !== 'string' || !data.creator.nick.trim()) return failure('INVALID_RESPONSE');
      state.protocolStorage = Object.assign(protocolStorage(context), state.protocolStorage, {
        appSession: JSON.stringify(state.appCredential), cookie: '', manualCookieTag: manualCookieTag(context)
      });
      return finish({ authenticated: true, accountId: 'enc:' + owner.encryptedUin, displayName: text(data.creator.nick), avatarUrl: image(data.creator.headpic) }, state);
    }
    if (state.sessionTag && state.sessionTag !== sessionTag(context)) return authError(context);
    const data = readResponse(response, state.key, context, state.allowEmpty, state.ag1);
    if (state.stage === 'account-membership') {
      const membership = membershipBadge(data.infoMap?.[account(context).uin]);
      if (membership) state.profile.membership = membership;
      return finish(state.profile, state);
    }
    if (data.error) {
      if (state.playbackCatalog && !state.appPlayback) return playbackCatalogFallback(state, context);
      if (state.stage === 'suggestions') return fallbackSuggestions(state, context);
      if (state.stage === 'album.tracks' && state.albumMetadata) return finish(state.albumMetadata, state);
      if (state.stage === 'search' && ['AUTH_REQUIRED', 'AUTH_EXPIRED', 'UNAVAILABLE', 'INVALID_RESPONSE'].indexOf(data.error) >= 0) {
        const fallback = searchFallback(state, context); if (fallback) return fallback;
      }
      return state.ownerPurpose === 'read' ? finish(state.readonlyPlaylist, state) : data;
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
      if (desktop && rows.length === 0 && total === 0) return searchFallback(state, context) || failure('UNAVAILABLE');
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
    if (state.stage === 'feed') {
      const sections = []; const errors = [];
      const categories = state.feedKind === 'discover' ? [{ id: '3317', title: '官方歌单' }, { id: 'charts', title: '排行榜' }, { id: 'tracks', title: '新歌' }, { id: 'albums', title: '新碟' }] : [];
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
        if (key === 'recommend') { section(key, '为你推荐', state.feedKind === 'home' ? 'hero' : 'playlists', (value.List || []).map(function (entry) { return ((entry.Playlist || {}).basic); }).filter(Boolean), playlist, 'playlist'); more = more || value.HasMore === true; }
        if (key === 'songs') { const rows = value.songlist || []; section(key, '新歌', 'tracks', rows.slice(state.offset, state.offset + state.limit), function (song) { return track(song, context); }, 'track'); more = more || state.offset + state.limit < rows.length; }
        if (key === 'albums') { section(key, '新碟', 'albums', value.albums || [], album, 'album'); more = more || state.offset + state.limit < Number(value.total); }
        if (key === 'charts') { const rows = []; (value.group || []).forEach(function (group) { rows.push.apply(rows, group.toplist || []); }); section(key, '排行榜', 'playlists', rows.slice(state.offset, state.offset + state.limit), chart, 'playlist'); more = more || state.offset + state.limit < rows.length; }
        if (key === 'category') { section(key, (categories.find(function (entry) { return entry.id === state.categoryId; }) || {}).title || '歌单', 'playlists', value.v_playlist || [], playlist, 'playlist'); more = more || state.offset + state.limit < Number(value.total); }
      });
      if (!sections.length && errors.length) return errors[0];
      // Home is a complete recommendation preview; Discover owns catalog pagination.
      const hasMore = state.feedKind === 'discover' && more;
      const result = { sections: sections, categories: categories, hasMore: hasMore };
      if (hasMore) result.nextCursor = String(state.offset + state.limit);
      return finish(result, state);
    }
    if (state.stage === 'detail') { const result = track(data.track_info, context); return result && result.trackId === state.trackId ? finish(result, state) : failure('NOT_FOUND'); }
    if (state.stage === 'lyrics-detail' || state.stage === 'playback-detail' || state.stage === 'playback-qualities' || state.stage === 'like-detail') {
      const song = state.playbackCatalog ? (Array.isArray(data.tracks) && data.tracks.find(function (track) { return object(track) && track.mid === state.trackId; })) : data.track_info;
      if (!song && state.playbackCatalog && !state.appPlayback) return playbackCatalogFallback(state, context);
      if (!song || song.mid !== state.trackId) return failure('NOT_FOUND');
      if (state.stage === 'lyrics-detail') return request('lyric', 'music.musichallSong.PlayLyricInfo', 'GetPlayLyricInfo', { songMID: song.mid, songID: song.id, qrc: 0, qrc_t: 0, trans: 1, roma: 0, crypt: 0 }, { stage: 'lyrics', trackId: song.mid, guid: state.guid }, context, false);
      if (state.stage === 'like-detail' && !(Number(song.id) > 0)) return failure('NOT_FOUND');
      if (state.stage === 'like-detail') return request('mutation', 'music.musicasset.PlaylistDetailWrite', state.liked ? 'AddSonglist' : 'DelSonglist', { dirId: 201, v_songInfo: [{ songType: Number(song.type) || 0, songId: song.id }] }, { stage: 'mutation', mutationSchema: 'code-only', allowEmpty: true, guid: state.guid, sessionTag: state.sessionTag, verifyTrackId: state.trackId, expectedLiked: state.liked }, context, false);
      if (state.stage === 'playback-qualities') return finish(playbackQualities(object(song.file) ? song.file : {}, state.playbackCatalog), state);
      return playbackRequest(song, state, context);
    }
    if (state.stage === 'lyrics') { const lyric = decodeBase64(data.lyric); return finish(lyric ? { text: lyric, translation: decodeBase64(data.trans) || undefined } : null, state); }
    if (state.stage === 'playback') return resource(data, state, context);
    if (state.stage === 'playback-cdn') {
      if (data.retcode !== undefined && statusCode(data.retcode) !== 0) return failure('UNAVAILABLE');
      return resource(Object.assign({}, state.playbackData, { sip: data.sip }), state, context);
    }
    if (state.stage === 'playlist.get' || state.stage === 'playlist.tracks') {
      if (Number(data.code)) return failure('UNAVAILABLE');
      if (state.stage === 'playlist.get') {
        const result = state.chart ? chart(data.data) : playlist(data.dirinfo);
        if (!result || result.playlistId !== state.playlistId) return failure('NOT_FOUND');
        if (!state.chart && Number(data.dirinfo.owndir) === 1 && !requireAuth(context)) return beginOwnerProof({
          ownerPurpose: 'read', playlistId: state.playlistId, readonlyPlaylist: result, metadata: data.dirinfo, guid: state.guid,
        }, context);
        return finish(result, state);
      }
      const rows = state.chart ? data.songInfoList : data.songlist;
      if (!Array.isArray(rows)) return failure('INVALID_RESPONSE');
      return paged(rows.map(function (value) { return track(value, context); }).filter(Boolean), state, state.chart ? (data.data || {}).totalNum : data.total_song_num, undefined, rows.length);
    }
    if (state.stage === 'album.get') {
      const result = album(Object.assign({}, data.basicInfo, { singer: (data.singer || {}).singerList || [] }));
      if (!result || result.albumId !== state.id) return failure('NOT_FOUND');
      const total = albumTrackCount(data);
      if (result.trackCount === undefined && total !== null) result.trackCount = total;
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
      const result = (data.singer_list || []).map(artist).find(function (value) { return value && value.artistId === state.id; });
      return result ? finish(result, state) : failure('NOT_FOUND');
    }
    if (state.stage === 'album.tracks' || state.stage === 'artist.tracks') {
      if (!Array.isArray(data.songList)) return failure('INVALID_RESPONSE');
      return paged(data.songList.map(function (entry) { return track(entry.songInfo, context); }).filter(Boolean), state, data.totalNum, undefined, data.songList.length);
    }
    if (state.stage === 'artist.albums') {
      if (!Array.isArray(data.albumList)) return failure('INVALID_RESPONSE');
      return paged(data.albumList.map(album).filter(Boolean), state, data.total, undefined, data.albumList.length);
    }
    if (state.stage === 'account' || state.stage === 'liked-profile') {
      const owner = profileOwner(data, context, state);
      if (!owner || typeof data.creator.nick !== 'string' || !data.creator.nick.trim()) return failure('INVALID_RESPONSE');
      if (state.stage === 'account') {
        const profile = { accountId: 'enc:' + owner.encryptedUin, displayName: text(data.creator.nick), avatarUrl: image(data.creator.headpic) };
        const membership = request('membership', 'userInfo.VipQueryServer', 'SRFVipQuery_V2', { uin_list: [owner.uin] },
          Object.assign({}, state, { stage: 'account-membership', profile }), context, false);
        if (!membership.request) return finish(profile, state);
        membership.request.errorResponse = true;
        return membership;
      }
      if (!Array.isArray(data.mymusic)) return failure('INVALID_RESPONSE');
      const favorite = data.mymusic.find(function (value) { return value && Number(value.type) === 1; });
      const favoriteId = positiveId(favorite && favorite.id);
      if (!favoriteId) return failure('INVALID_RESPONSE');
      if (state.metadataOnly) {
        return request('playlist', 'music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {
          disstid: Number(favoriteId), userinfo: 1, tag: 1, orderlist: 1, song_begin: 0, song_num: 1, onlysonglist: 0, enc_host_uin: '', ctx: 1
        }, Object.assign(state, { stage: 'liked-metadata', playlistId: favoriteId, creatorName: text(data.creator.nick), favoriteTitle: text(favorite.title) }), context, false);
      }
      return request('playlist', 'music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', { disstid: Number(favoriteId), song_begin: state.offset, song_num: state.limit, ctx: 1 }, Object.assign(state, { stage: 'liked-tracks' }), context, false);
    }
    if (state.stage === 'liked-metadata') {
      if (Number(data.code)) return failure('UNAVAILABLE');
      const info = object(data.dirinfo) ? data.dirinfo : null;
      const result = info ? playlist(Object.assign({}, info, {
        title: text(info.title).trim() || text(info.dissname).trim() || text(info.diss_name).trim() ||
          text(info.dirName).trim() || text(info.name).trim() || state.favoriteTitle.trim(),
      })) : null;
      if (!result || result.playlistId !== state.playlistId) return failure('INVALID_RESPONSE');
      if (!result.creatorName && state.creatorName) result.creatorName = state.creatorName;
      if (result.trackCount === undefined) {
        const total = statusCode(data.total_song_num);
        if (total !== null && total >= 0) result.trackCount = total;
      }
      return finish(result, state);
    }
    if (state.stage === 'liked-tracks') {
      if (Number(data.code)) return failure('UNAVAILABLE');
      if (!Array.isArray(data.songlist)) return failure('INVALID_RESPONSE');
      return paged(data.songlist.map(function (value) { return track(value, context); }).filter(Boolean).map(function (value) { return item('track', value); }), state, data.total_song_num, undefined, data.songlist.length);
    }
    if (state.stage === 'library.createdPlaylists') {
      if (!ownerListMatches(data, state.owner)) return failure('UNSUPPORTED');
      const proven = state.offset === 0 && state.createdOffset === undefined ? directoryProof(data, state.owner) : null;
      const items = state.createdItems || [];
      const start = state.createdOffset === undefined ? state.offset : state.createdOffset;
      let consumed = 0;
      // System directories do not consume visible slots, but do advance the server cursor.
      while (consumed < data.disslist.length && items.length < state.limit) {
        const value = data.disslist[consumed++];
        if (!editableDirectory(value.dirid)) continue;
        const parsed = playlist(value, Boolean(proven && proven[String(value.tid)]));
        if (parsed) items.push(item('playlist', parsed));
      }
      const next = start + consumed;
      if (!Number.isSafeInteger(next) || next > 2147483647) return failure('INVALID_RESPONSE');
      const total = Number(data.totoal);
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
    if (state.stage === 'created') {
      const result = data.result;
      if (Object.keys(data).length !== 1 || !object(result) || Object.keys(result).some(function (key) { return key !== 'tid' && key !== 'dirId'; })) return failure('INVALID_RESPONSE');
      const id = positiveId(result.tid);
      return id && editableDirectory(result.dirId) ? finish({ playlistId: id, title: state.title, artworkUrl: '', description: state.description, trackCount: 0 }, state) : failure('INVALID_RESPONSE');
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
    if (state.stage === 'owner-list') {
      const proven = directoryProof(data, state.owner);
      const proof = proven && proven[state.playlistId];
      if (!proof) return state.ownerPurpose === 'read' ? finish(state.readonlyPlaylist, state) : failure('UNSUPPORTED');
      if (state.ownerPurpose === 'read') {
        if (!ownerFieldsMatch(state.metadata, state.owner) || positiveId(state.metadata.dirid) !== String(proof.dirId)) return finish(state.readonlyPlaylist, state);
        return finish(Object.assign({}, state.readonlyPlaylist, { editableActions: EDIT_ACTIONS.slice() }), state);
      }
      const params = state.params; const op = state.mutation;
      const next = { guid: state.guid, sessionTag: state.sessionTag, owner: state.owner, dirId: proof.dirId, playlistId: state.playlistId, params: params, mutation: op };
      if (op === 'playlist.delete') return request('mutation', 'music.musicasset.PlaylistBaseWrite', 'DelPlaylist', { dirId: proof.dirId },
        Object.assign(next, { stage: 'mutation', allowEmpty: true, mutationSchema: 'zero-result' }), context, false);
      if (op === 'playlist.update') return playlistRequest({ playlistId: state.playlistId, limit: 1 }, 'owned-update-detail', context, next);
      const nodes = {};
      params.trackIds.forEach(function (id, index) { nodes['song' + index] = moduleCall('music.pf_song_detail_svr', 'get_song_detail_yqq', { song_mid: id }); });
      return batch(nodes, Object.assign(next, { stage: 'playlist-song-details', trackIds: params.trackIds }), context, false);
    }
    if (state.stage === 'owned-update-detail') {
      const info = data.dirinfo;
      if (data.code !== undefined && statusCode(data.code) !== 0 || !object(info) || positiveId(info.id) !== state.playlistId ||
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
      }, { stage: 'mutation', allowEmpty: true, mutationSchema: 'code-only', guid: state.guid, sessionTag: state.sessionTag }, context, false);
    }
    if (state.stage === 'playlist-song-details') {
      const songs = [];
      for (let index = 0; index < state.trackIds.length; index++) {
        const detail = node(data, 'song' + index, context); if (detail.error) return detail;
        const song = detail.track_info;
        if (!song || song.mid !== state.trackIds[index] || !(Number(song.id) > 0)) return failure('NOT_FOUND');
        songs.push({ songType: Number(song.type) || 0, songId: Number(song.id) });
      }
      return request('mutation', 'music.musicasset.PlaylistDetailWrite', state.mutation === 'playlist.addTracks' ? 'AddSonglist' : 'DelSonglist', { dirId: state.dirId, v_songInfo: songs }, { stage: 'mutation', allowEmpty: true, mutationSchema: 'code-only', guid: state.guid, sessionTag: state.sessionTag }, context, false);
    }
    if (state.stage === 'mutation') {
      const error = confirmedMutation(data, state.mutationSchema);
      // A successful QQ child status can carry a newer acknowledgement shape.
      // Confirm the requested state by reading its canonical flag before reporting success.
      if (error && error.error === 'INVALID_RESPONSE' && operation === 'track.like' && mid(state.verifyTrackId)) {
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
