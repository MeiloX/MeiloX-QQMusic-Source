// SPDX-License-Identifier: GPL-3.0-only
export function recentSongsModule(limit) {
  return {
    module: 'music.musicasset.PlayRecentlyRead', method: 'GetPlayRecentlyInfo',
    param: { requestCnt: limit, type: 2, updateTime: 0, lastTime: 0 }
  };
}

export function recentSongs(rows, limit, track) {
  const seen = new Set();
  const songs = [];
  for (const row of rows) {
    const item = track(row?.track);
    if (!item || seen.has(item.trackId)) continue;
    seen.add(item.trackId);
    const artists = item.artists.slice(0, 50);
    const song = {
      id: item.trackId, name: item.title, artists: artists.map(artist => artist.name),
      album: item.album.title, coverUrl: item.artworkUrl, durationMs: item.durationMs
    };
    if (artists.length && artists.every(artist => artist.artistId)) song.artistIds = artists.map(artist => artist.artistId);
    if (item.album.albumId) song.albumId = item.album.albumId;
    const time = Number(row.lastTime);
    if (Number.isSafeInteger(time) && time > 0) song.playedAt = time < 100000000000 ? time * 1000 : time;
    songs.push(song);
    if (songs.length === limit) break;
  }
  return songs;
}

// QQ's web player reports elapsed seconds to its listening endpoint when leaving a song.
export function listeningRequest(state, uin) {
  const params = {
    Count: 1, Fqq: uin, Fguid: state.guid, Ffromtag1: 10050, Ffromtag2: state.numericSongId,
    Fsong_id: state.numericSongId, Fplay_time: state.playedSeconds, Fstart_time: state.endedAt,
    Ftype: state.webType, Fversion: 1, Fid1: 0
  };
  const query = Object.entries(params).map(([key, value]) => key + '=' + encodeURIComponent(value)).join('&');
  return {
    url: 'https://stat6.y.qq.com/pc/fcgi-bin/cgi_music_webreport.fcg?' + query, method: 'GET',
    headers: { Referer: 'https://y.qq.com/' }, errorResponse: true
  };
}
