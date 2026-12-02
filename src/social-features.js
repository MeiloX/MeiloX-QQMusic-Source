// SPDX-License-Identifier: GPL-3.0-only
import { unbase64 } from './transport.js';

const result = value => ({ result: value });
const failure = error => ({ error });
const invalid = () => failure('INVALID_RESPONSE');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f]/.test(value);
const size = (value, max = 100) => Math.max(1, Math.min(max, Number.isInteger(value) ? value : 20));
const millis = value => nonnegative(value) && value < 100000000000 ? value * 1000 : nonnegative(value) ? value : 0;
const enc = value => token(value) ? 'enc:' + value : null;
const relationModule = (method, host, from, limit) => ({ module: 'music.concern.RelationList', method,
  param: { HostUin: host, From: from, Size: limit } });
function encryptedId(value) {
  return typeof value === 'string' && value.startsWith('enc:') && token(value.slice(4)) ? value.slice(4) : null;
}

function messageUuid(context) {
  let bytes;
  try { bytes = unbase64(context.secureRandomBase64).slice(-16); } catch (_) { return null; }
  if (bytes.length !== 16) return null;
  bytes[6] = bytes[6] & 15 | 64;
  bytes[8] = bytes[8] & 63 | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function createSocialFeatures({ request, requestAndroid, detail, profile, profileOwner, cgi, requireAuth, sessionTag, account,
    appCredential, collection, mid, positiveId, text, image, playlist, profileFavorite, membershipBadge, relationRequest, node, artist }) {
  function rpc(module, method, param, state, context, android = false) {
    const auth = android && appCredential(context);
    return auth ? requestAndroid(module, method, param, state, context, auth) : request('social', module, method, param, state, context, false);
  }

  function comments(state, context) {
    const { action, args, bizId, bizType } = state;
    const p = { BizType: bizType, BizId: bizId };
    if (action === 'sendComment') {
      p.Content = args.content.trim();
      if (args.reply) p.RepliedCmId = args.commentId;
      return rpc('music.globalComment.CommentWriteServer', 'AddComment', p, state, context);
    }
    const method = { recommended: 'GetRecCommentList', hot: 'GetHotCommentList', time: 'GetNewCommentList' }[args.sortType];
    if (!method) return failure('UNSUPPORTED');
    const extra = args.sortType === 'hot' ? { HotType: 1, WithAirborne: 0 } : args.sortType === 'time'
      ? { FromCommentId: '', WithHot: 0 } : { Flag: 1, CmListUIVer: 1, AudioEnable: 1 };
    return rpc('music.globalComment.CommentRead', method, { ...p, ...extra, PicEnable: 1,
      PageSize: size(args.pageSize), PageNum: Math.max(0, (args.pageNo || 1) - 1), LastCommentSeqNo: args.cursor || '' }, state, context);
  }

  function commentAction(action, args, context) {
    const bizType = { track: 1, album: 2, playlist: 3 }[args.contentType];
    if (!bizType) return failure('UNSUPPORTED');
    const id = args.contentId;
    if (bizType === 3 ? !positiveId(id) : !mid(id)) return failure('NOT_FOUND');
    const state = { stage: 'social-feature', action, args, bizType, sessionTag: sessionTag(context) };
    if (action === 'likeComment' || action === 'sendComment') {
      const denied = requireAuth(context); if (denied) return denied;
    }
    if (action === 'likeComment') {
      if (!token(args.commentId) || typeof args.liked !== 'boolean') return invalid();
      return rpc('GlobalComment.GlobalCommentWriteServer', 'UpdateHotComment',
        { comment_id: args.commentId, type: args.liked ? 3 : 4, uin: account(context).uin }, state, context);
    }
    if (action === 'floorComments') {
      if (!token(args.parentCommentId)) return invalid();
      if (args.time > 0 && !args.cursor) return failure('UNSUPPORTED');
      let last = {};
      if (args.cursor) {
        try { last = JSON.parse(args.cursor); } catch (_) { return invalid(); }
        if (!record(last) || last.root !== args.parentCommentId || !token(last.seq) || typeof last.score !== 'string' ||
            last.score.length > 256 || !Number.isInteger(last.page) || last.page < 1) return invalid();
      }
      return rpc('music.globalComment.CommentRead', 'GetReplyCommentList', { RootCmId: args.parentCommentId,
        LastCommentSeqNo: last.seq || '', LastRankScore: last.score || '', PageSize: size(args.limit), PageNum: last.page || 0,
        RankType: 0, PicEnable: 1 }, { ...state, page: last.page || 0 }, context);
    }
    if (action === 'sendComment' && (typeof args.content !== 'string' || !args.content.trim() || args.content.length > 20000 ||
        args.reply && !token(args.commentId))) return invalid();
    if (action === 'comments' && args.cursor && !token(args.cursor)) return invalid();
    if (bizType === 1) return detail(id, 'social-track-id', context, state);
    if (bizType === 2) return request('album', 'music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail',
      { albumMid: id }, { ...state, stage: 'social-album-id' }, context, false);
    return comments({ ...state, bizId: positiveId(id) }, context);
  }

  function accountAction(action, args, context) {
    const state = { stage: 'social-feature', action, args, sessionTag: sessionTag(context) };
    if (action === 'accountProfile') {
      const denied = requireAuth(context); return denied || profile(state, context);
    }
    if (action === 'setArtistFollowed') {
      if (typeof args.followed !== 'boolean') return invalid();
      return collection({ type: 'artist', id: args.id, saved: args.followed }, context, true);
    }
    const user = encryptedId(args.userId);
    if (!user) return failure('NOT_FOUND');
    const offset = args.offset || 0;
    if (!nonnegative(offset)) return invalid();
    if (action === 'accountDetail' || action === 'accountPlaylists') return cgi('/rsc/fcgi-bin/fcg_get_profile_homepage.fcg',
      { cid: 205360838, ct: 24, userid: user, reqfrom: 1, reqtype: 0, needNewCode: 0 },
      { ...state, stage: action === 'accountPlaylists' ? 'social-playlist-privacy' : state.stage }, context);
    const denied = requireAuth(context); if (denied) return denied;
    const limit = size(args.pageSize);
    if (args.type === 'Following') {
      const nodes = { singers: relationModule('GetFollowSingerList', user, offset, limit) };
      if (offset === 0) nodes.people = relationModule('GetFollowUserList', user, 0, limit);
      return relationRequest(nodes, { ...state, stage: 'social-following' }, context);
    }
    if (args.type !== 'Followers') return invalid();
    return rpc('music.concern.RelationList', 'GetFansList', { HostUin: user, From: offset, Size: limit }, state, context, true);
  }

  function relationPage(data, singers = false) {
    if (data.error) return data;
    if (data.LockFlag) return failure('PERMISSION_DENIED');
    if ((!Array.isArray(data.List) && data.List !== null) || typeof data.HasMore !== 'boolean') return invalid();
    const users = [];
    for (const row of data.List || []) {
      const singer = singers ? artist(row) : null;
      const id = singers ? singer && 'artist:' + singer.artistId : enc(row?.EncUin);
      if (!id || typeof row.Name !== 'string' || !row.Name.trim()) return invalid();
      const user = { id, nickname: text(row.Name), avatarUrl: singer?.artworkUrl || image(row.AvatarUrl), signature: text(row.Desc) };
      if (singer) user.artistId = singer.artistId;
      users.push(user);
    }
    if (!users.length && data.HasMore) return invalid();
    return { users, hasMore: data.HasMore, total: data.Total };
  }

  // QQ's profile counts both the singer and user tabs. Expose the same two lists in tab order.
  function followingPage(data, state, context) {
    const { args } = state, offset = args.offset || 0, limit = size(args.pageSize);
    let singers = state.singers || [];
    const people = data.people ? relationPage(node(data, 'people', context)) : null;
    if (people?.error) return people;
    if (state.stage === 'social-following') {
      const page = relationPage(node(data, 'singers', context), true);
      if (page.error) return page;
      singers = page.users;
      if (singers.length > limit) return invalid();
      if (page.hasMore) return result({ users: singers, hasMore: true, nextOffset: offset + singers.length });
      if (offset > 0) {
        if (!singers.length && !nonnegative(page.total)) return invalid();
        const from = singers.length ? 0 : Math.max(0, offset - page.total);
        return relationRequest({ people: relationModule('GetFollowUserList', encryptedId(args.userId), from, Math.max(1, limit - singers.length)) },
          { ...state, stage: 'social-following-users', singers }, context);
      }
    }
    if (!people) return invalid();
    const room = limit - singers.length;
    const users = singers.concat(people.users.slice(0, room));
    return result({ users, hasMore: people.users.length > room || people.hasMore, nextOffset: offset + users.length });
  }

  function messageAction(action, args, context) {
    const denied = requireAuth(context); if (denied) return denied;
    const state = { stage: 'social-feature', action, args, sessionTag: sessionTag(context) };
    if (action === 'privateConversations') return rpc('music.privateMsg.PrivateMsgRead', 'GetSessionList',
      { last_id: '', order: 1, size: size(args.limit, 50), last_time: 0, from: 0, FansFlag: 1 }, state, context, true);
    if (action === 'messageContacts') {
      const offset = args.offset || 0, pageSize = size(args.pageSize, 50);
      if (!nonnegative(offset) || offset % pageSize !== 0) return invalid();
      return rpc('music.homepage.Friendship', 'GetFriendList', { Page: offset / pageSize, PageSize: pageSize }, state, context, true);
    }
    const sending = action === 'sendPrivateText';
    if (sending && (!Array.isArray(args.userIds) || args.userIds.length !== 1 || typeof args.message !== 'string' ||
        !args.message.trim() || args.message.length > 20000)) return invalid();
    const recipient = encryptedId(sending ? args.userIds[0] : args.userId);
    if (!recipient) return failure('NOT_FOUND');
    return rpc('music.privateMsg.PrivateMsgRead', 'GetMessage', { user_id: recipient, order: 1, size: sending ? 1 : 50, flag: 0 },
      sending ? { ...state, stage: 'social-message-recipient' } : state, context, true);
  }

  function invoke({ feature, action, parameters = {} }, context) {
    if (feature === 'social') {
      if (action === 'shareLink') {
        const { kind, id } = parameters.resource || {};
        if (kind === 'Song' && mid(id)) return result('https://y.qq.com/n/ryqq/songDetail/' + id);
        if (kind === 'Album' && mid(id)) return result('https://y.qq.com/n/ryqq/albumDetail/' + id);
        if (kind === 'Playlist' && positiveId(id)) return result('https://y.qq.com/n/ryqq/playlist/' + id);
        return result(null);
      }
      if (['comments', 'floorComments', 'likeComment', 'sendComment'].includes(action)) return commentAction(action, parameters, context);
    }
    if (feature === 'account' && ['accountProfile', 'accountDetail', 'accountConnections', 'accountPlaylists', 'setArtistFollowed'].includes(action)) {
      return accountAction(action, parameters, context);
    }
    if (feature === 'messages' && ['privateConversations', 'privateMessages', 'messageContacts', 'sendPrivateText'].includes(action)) {
      return messageAction(action, parameters, context);
    }
    return null;
  }

  function commentPage(data, state) {
    if (data.SubCode !== undefined && data.SubCode !== 0) return failure('UNAVAILABLE');
    const list = data.CommentList;
    if (!record(list) || ![0,1,false,true].includes(list.HasMore) || (list.Comments !== null && !Array.isArray(list.Comments))) return invalid();
    const rows = list.Comments || [];
    const seen = new Set(), comments = [];
    let consumed = 0;
    for (const row of rows) {
      consumed++;
      const user = enc(row?.EncryptUin);
      if (!user || !token(row.CmId) || seen.has(row.CmId) || typeof row.Nick !== 'string' || !row.Nick.trim() || typeof row.Content !== 'string') continue;
      seen.add(row.CmId);
      comments.push({ commentId: row.CmId, content: text(row.Content), time: millis(row.PubTime), liked: row.IsPraised === 1,
        likedCount: nonnegative(row.PraiseNum) ? row.PraiseNum : 0, replyCount: nonnegative(row.ReplyCnt) ? row.ReplyCnt : 0,
        user: { id: user, nickname: text(row.Nick), avatarUrl: image(row.Avatar) } });
      if (comments.length === 100) break;
    }
    if (rows.length && !comments.length) return invalid();
    const last = rows[consumed - 1];
    const hasMore = Boolean((list.HasMore || rows.length > consumed) && token(last?.SeqNo));
    const page = { comments, hasMore, totalCount: nonnegative(list.Total) ? list.Total : 0 };
    if (hasMore) page.cursor = state.action === 'floorComments'
      ? JSON.stringify({ root: state.args.parentCommentId, seq: last.SeqNo, score: String(last.RankScore ?? ''), page: state.page + 1 })
      : last.SeqNo;
    return result(page);
  }

  function contact(id, nick, avatar) {
    return enc(id) && typeof nick === 'string' && nick.trim() ? { id: enc(id), nickname: text(nick), avatarUrl: image(avatar) } : null;
  }

  function messageText(message) {
    const meta = message?.meta_data;
    return text(meta?.content || meta?.title || message?.tips);
  }

  function response(data, state, context) {
    const { action, args } = state;
    if (state.stage === 'social-membership') {
      const badge = membershipBadge(data.infoMap?.[account(context).uin]);
      if (badge) state.profile.membership = badge;
      return result(state.profile);
    }
    if (data.error) return data;
    if (state.stage === 'social-following' || state.stage === 'social-following-users') return followingPage(data, state, context);
    if (state.stage === 'social-message-recipient') {
      const peer = data.session?.user;
      if (data.subcode !== 0 || !token(data.session?.session_id) || !token(peer?.uin) || enc(peer.encrypt_uin) !== args.userIds[0]) return failure('UNAVAILABLE');
      const last = Array.isArray(data.messages) && data.messages[0];
      const key = messageUuid(context);
      if (!key) return failure('UNAVAILABLE');
      const param = { user_id: peer.uin, session_id: data.session.session_id, last_msg_seq: nonnegative(last?.sequence) ? last.sequence : 0,
        entrance: 0, client_key: key, msg_type: 0, meta_data: { content: args.message }, user_input: args.message, super_msg_flag: 0 };
      if (token(last?.id)) param.last_id = last.id;
      return rpc('music.privateMsg.PrivateMsgWrite', 'SendMessageAsync', param, { ...state, stage: 'social-feature', keySent: key }, context, true);
    }
    if (action === 'sendPrivateText') {
      if (data.identify_url) return failure('VERIFICATION_REQUIRED');
      if (data.reason !== 0 || enc(data.session?.user?.encrypt_uin) !== args.userIds[0] || !Array.isArray(data.messages)) return failure('UNAVAILABLE');
      const acknowledged = data.messages.some(msg => token(msg?.id) && msg.result === 0 && msg.client_key === state.keySent);
      return acknowledged ? result(true) : failure('UNAVAILABLE');
    }
    if (state.stage === 'social-playlist-privacy' || state.stage === 'social-playlist-owner') {
      const user = encryptedId(args.userId), creator = data.creator;
      if (state.stage === 'social-playlist-owner') {
        if (profileOwner(data, context, state)?.encryptedUin !== user) return failure('PERMISSION_DENIED');
      } else {
        if (!user || creator?.encrypt_uin !== user) return invalid();
        const self = String(creator.uin) === account(context).uin && account(context).uin !== '0';
        if (!self && (Number(creator.diss_lock) > 0 || Number(creator.islock) > 0)) {
          if (requireAuth(context) || Number(creator.uin) > 0) return failure('PERMISSION_DENIED');
          return profile({ ...state, stage: 'social-playlist-owner' }, context);
        }
      }
      return cgi('/rsc/fcgi-bin/fcg_user_created_diss', { hostuin: user, sin: args.offset || 0, size: size(args.limit) },
        { ...state, stage: 'social-feature', favorite: profileFavorite(data) }, context);
    }
    if (state.stage === 'social-track-id' || state.stage === 'social-album-id') {
      const song = data.track_info, album = data.basicInfo;
      const bizId = state.bizType === 1 ? song?.mid === args.contentId && positiveId(song.id)
        : album?.albumMid === args.contentId && positiveId(album.albumID);
      return bizId ? comments({ ...state, stage: 'social-feature', bizId }, context) : failure('NOT_FOUND');
    }
    if (action === 'comments' || action === 'floorComments') return commentPage(data, state);
    if (action === 'likeComment') return data.code === 0 && data.subcode === 0 ? result(true) : failure('UNAVAILABLE');
    if (action === 'sendComment') {
      if (data.VerifyUrl) return failure('VERIFICATION_REQUIRED');
      return data.SubCode === 0 && token(data.AddedCmId) ? result(true) : failure('UNAVAILABLE');
    }
    if (action === 'privateConversations') {
      if (data.subcode !== 0 || !Array.isArray(data.sessions) && data.sessions !== null) return invalid();
      const rows = [];
      for (const session of data.sessions || []) {
        const peer = session?.user, fromUser = contact(peer?.encrypt_uin, peer?.nick, peer?.avatar);
        if (!fromUser || !token(session.session_id)) continue;
        rows.push({ id: session.session_id, fromUser, lastMessageTime: millis(session.sort_time),
          summary: messageText(session.new_msg), unreadCount: nonnegative(session.new_msg_cnt) ? session.new_msg_cnt : 0 });
      }
      return result(rows);
    }
    if (action === 'privateMessages') {
      if (data.subcode !== 0 || !Array.isArray(data.messages) && data.messages !== null) return invalid();
      const peer = data.session?.user;
      if ((peer || data.messages?.length) && enc(peer?.encrypt_uin) !== args.userId) return invalid();
      const recipient = contact(peer?.encrypt_uin, peer?.nick, peer?.avatar);
      const rows = [];
      for (const message of data.messages || []) {
        const user = message?.from_user, fromUser = contact(user?.encrypt_uin, user?.nick, user?.avatar);
        if (!token(message?.id) || !fromUser) continue;
        const item = { id: message.id, fromUser, time: millis(message.time), payload: { text: messageText(message) } };
        if (recipient && fromUser.id !== recipient.id) item.toUser = recipient;
        rows.push(item);
      }
      return result(rows);
    }
    if (action === 'messageContacts') {
      if (!Array.isArray(data.Friends) && data.Friends !== null || ![0,1,false,true].includes(data.HasMore)) return invalid();
      const rows = data.Friends || [], contacts = rows.map(row => contact(row?.EncryptUin, row?.UserName, row?.AvatarUrl)).filter(Boolean);
      return result({ contacts, hasMore: Boolean(data.HasMore && rows.length), nextOffset: (args.offset || 0) + size(args.pageSize, 50) });
    }
    if (action === 'accountProfile' || action === 'accountDetail') {
      const self = action === 'accountProfile', creator = data.creator;
      const owner = self ? profileOwner(data, context, state)?.encryptedUin : encryptedId(args.userId);
      if (!owner || creator?.encrypt_uin !== owner || typeof creator.nick !== 'string' || !creator.nick.trim()) return invalid();
      const info = { id: enc(owner), nickname: text(creator.nick), avatarUrl: image(creator.headpic) };
      const counts = { follows: creator.nums?.follownum, followers: creator.nums?.fansnum, playlistCount: data.mydiss?.num };
      for (const [key, value] of Object.entries(counts)) if (nonnegative(value)) info[key] = value;
      if (!self) {
        const value = { profile: info };
        if (nonnegative(creator.lvinfo?.level)) value.level = creator.lvinfo.level;
        return result(value);
      }
      const frame = request('membership', 'userInfo.VipQueryServer', 'SRFVipQuery_V2', { uin_list: [account(context).uin] },
        { ...state, stage: 'social-membership', profile: info }, context, false);
      if (!frame.request) return result(info);
      frame.request.errorResponse = true;
      return frame;
    }
    if (action === 'accountConnections') {
      const page = relationPage(data);
      if (page.error) return page;
      return result({ users: page.users, hasMore: page.hasMore, nextOffset: (args.offset || 0) + page.users.length });
    }
    if (action === 'accountPlaylists') {
      if (data.encrypt_uin !== encryptedId(args.userId) || !Array.isArray(data.disslist)) return invalid();
      const rows = data.disslist, offset = args.offset || 0;
      const playlists = [];
      for (const row of rows) {
        const dirId = positiveId(row?.dirid ?? row?.dirId);
        if (dirId === '205' || dirId === '206') continue;
        const item = playlist(row);
        if (!item) continue;
        const coverUrl = item.artworkUrl || (dirId === '201' && item.playlistId === state.favorite?.id ? state.favorite.artworkUrl : '');
        playlists.push({ id: item.playlistId, name: item.title, coverUrl,
          trackCount: item.trackCount || 0, creatorId: args.userId, ...(dirId === '201' ? { isLikedPlaylist: true } : {}) });
      }
      return result({ playlists, hasMore: rows.length > 0 && (nonnegative(data.totoal) ? offset + rows.length < data.totoal : rows.length === size(args.limit)), nextOffset: offset + rows.length });
    }
    return failure('UNSUPPORTED');
  }
  return { invoke, response };
}
