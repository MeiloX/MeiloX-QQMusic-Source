// SPDX-License-Identifier: GPL-3.0-only

const nonnegative = n => Number.isSafeInteger(n) && n >= 0;
export const cloudPageSize = 100;

export function featurePage(parameters, fallback, maximum) {
  const { offset = 0, limit = fallback } = parameters;
  return nonnegative(offset) && offset <= 2147483647 && Number.isInteger(limit) && limit > 0 && limit <= maximum
    ? { offset, limit } : null;
}

export function cloudPage(data, state, toTrack, fileKey, decodeName) {
  if (data.info_list == null && Number(data.total) !== 0 && Number(data.has_more) !== 0) return { error: 'INVALID_RESPONSE' };
  const rows = data.info_list ?? [];
  const pageNo = Math.floor(state.offset / cloudPageSize) + 1;
  if (!Array.isArray(rows) || rows.length > cloudPageSize ||
      data.page_no != null && Number(data.page_no) !== pageNo ||
      data.page_size != null && Number(data.page_size) !== cloudPageSize) return { error: 'INVALID_RESPONSE' };
  const start = state.offset % cloudPageSize;
  const window = rows.slice(start, start + state.limit);
  const songs = [];
  for (const row of window) {
    if (!row || typeof row !== 'object') continue;
    const track = toTrack(row.song_info);
    const trackId = Number(row.matched) === 2 ? null : track?.trackId;
    const fileId = typeof row.file_id === 'string' && row.file_id.trim();
    const id = fileId ? fileKey(fileId) : trackId;
    const filename = typeof row.filename === 'string' ? row.filename : '';
    const decoded = /^[A-Za-z0-9+/]+={0,2}$/.test(filename) && filename.length % 4 === 0 ? decodeName(filename) : '';
    const name = track?.title || row.song_info?.title || row.song_info?.name ||
      (decoded && !/[\x00-\x1f\x7f]/.test(decoded) ? decoded : filename);
    if (!id || typeof name !== 'string' || !name.trim()) continue;
    const entry = { id, name, trackId: trackId || null };
    if (track) {
      entry.artist = track.artists.map(artist => artist.name).join(' / ');
      entry.album = track.album.title;
      entry.coverUrl = track.artworkUrl;
      entry.durationMs = track.durationMs;
    }
    const timestamp = Number(row.timestamp);
    if (nonnegative(timestamp)) entry.addTime = timestamp < 1e11 ? timestamp * 1000 : timestamp;
    songs.push(entry);
  }
  const nextOffset = state.offset + window.length;
  const hasMore = window.length > 0 && (start + window.length < rows.length ||
    rows.length === cloudPageSize && (Number(data.has_more) === 1 || nonnegative(data.total) && nextOffset < data.total));
  return { result: { songs, count: nonnegative(data.total) ? data.total : (pageNo - 1) * cloudPageSize + rows.length,
    hasMore, nextOffset } };
}

export function radioSections(groups, image, signedIn) {
  if (!Array.isArray(groups)) return null;
  const sections = [];
  const groupIds = new Set();
  for (const group of groups) {
    if (!Number.isSafeInteger(group?.id) || group.id <= 0 || !group.title || !Array.isArray(group.list) || groupIds.has(group.id)) continue;
    groupIds.add(group.id);
    const seen = new Set(), cards = [];
    for (const station of group.list) {
      if (!Number.isSafeInteger(station?.id) || station.id <= 0 || typeof station.title !== 'string' || !station.title.trim() ||
          seen.has(station.id) || station.id === 99 && !signedIn) continue;
      seen.add(station.id);
      cards.push({ id: 'station-' + station.id, title: station.title, artworkUrl: image(station.pic_url),
        target: station.id === 99 ? { kind: 'radio' } : { kind: 'queue', feature: 'discovery', action: 'stationTracks',
          parameters: { id: station.id } } });
      if (cards.length === 30) break;
    }
    if (cards.length) sections.push({ id: 'stations-' + group.id, title: group.title, layout: 'hero', items: [], cards });
    if (sections.length === 30) break;
  }
  return sections;
}

export function podcastFromAlbum(raw, asAlbum) {
  const album = asAlbum(raw);
  if (!album) return null;
  const host = album.artists.find(artist => artist.artistId && artist.name);
  const result = { id: album.albumId, name: album.title, picUrl: album.artworkUrl };
  if (album.description) result.description = album.description;
  if (host) result.host = { id: host.artistId, nickname: host.name };
  if (nonnegative(raw.audio_play?.play_num)) result.playCount = raw.audio_play.play_num;
  if (nonnegative(album.trackCount)) result.programCount = album.trackCount;
  return result;
}

export function podcastProgram(row, albumId, toTrack) {
  const track = toTrack(row?.songInfo);
  if (!track || track.album?.albumId !== albumId || !track.album.title) return null;
  const result = { id: track.trackId, name: track.title, mainSongId: track.trackId, radioId: albumId,
    radioName: track.album.title, coverUrl: track.artworkUrl, durationMs: track.durationMs };
  const host = track.artists.find(artist => artist.artistId && artist.name);
  if (host) result.host = { id: host.artistId, nickname: host.name };
  if (nonnegative(row.listenCount)) result.listenerCount = row.listenCount;
  if (nonnegative(row.uploadTime) && row.uploadTime > 0) result.createTime = row.uploadTime * (row.uploadTime < 1e11 ? 1000 : 1);
  return result;
}
