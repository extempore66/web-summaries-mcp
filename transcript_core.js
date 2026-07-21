const INNERTUBE_API_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const INNERTUBE_CLIENT_VERSION = '20.10.38';

export function extractVideoId(input) {
  const trimmed = input.trim();
  const match = trimmed.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([a-zA-Z0-9_-]{11})/);
  if (match) return match[1];
  return /^[a-zA-Z0-9_-]{11}$/.test(trimmed) ? trimmed : null;
}

export async function fetchTranscript(videoId) {
  const resp = await fetch(INNERTUBE_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': `com.google.android.youtube/${INNERTUBE_CLIENT_VERSION} (Linux; U; Android 14)`,
      'Accept-Encoding': 'gzip, deflate, br',
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: 'ANDROID',
          clientVersion: INNERTUBE_CLIENT_VERSION,
        },
      },
      videoId,
    }),
  });

  if (!resp.ok) throw new Error(`InnerTube API returned ${resp.status}`);

  const data = await resp.json();
  const captionTracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;

  if (!Array.isArray(captionTracks) || captionTracks.length === 0) {
    throw new Error('No caption tracks found for this video.');
  }

  const track = captionTracks.find(t => t.languageCode === 'en') ?? captionTracks[0];

  const xmlResp = await fetch(track.baseUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  if (!xmlResp.ok) throw new Error(`Transcript fetch returned ${xmlResp.status}`);
  const xml = await xmlResp.text();

  const results = parseSrv3(xml) || parseClassic(xml);
  if (!results || results.length === 0) throw new Error('Could not parse transcript XML.');

  return { entries: results, language: track.languageCode };
}

function parseSrv3(xml) {
  const results = [];
  const pRegex = /<p\s+t="(\d+)"\s+d="(\d+)"[^>]*>([\s\S]*?)<\/p>/g;
  let match;
  while ((match = pRegex.exec(xml)) !== null) {
    const startMs = parseInt(match[1], 10);
    const durMs = parseInt(match[2], 10);
    const inner = match[3];
    let text = '';
    const sRegex = /<s[^>]*>([^<]*)<\/s>/g;
    let sMatch;
    while ((sMatch = sRegex.exec(inner)) !== null) text += sMatch[1];
    if (!text) text = inner.replace(/<[^>]+>/g, '');
    text = decodeEntities(text).trim();
    if (text) results.push({ offset: startMs / 1000, duration: durMs / 1000, text });
  }
  return results.length > 0 ? results : null;
}

function parseClassic(xml) {
  const RE = /<text start="([^"]*)" dur="([^"]*)">([^<]*)<\/text>/g;
  const results = [...xml.matchAll(RE)].map(m => ({
    offset: parseFloat(m[1]),
    duration: parseFloat(m[2]),
    text: decodeEntities(m[3]),
  }));
  return results.length > 0 ? results : null;
}

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

export function formatTimestamp(seconds) {
  const m = Math.floor(seconds / 60).toString().padStart(2, '0');
  const s = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

export function entriesToText(entries) {
  return entries.map(e => `[${formatTimestamp(e.offset)}] ${e.text}`).join('\n');
}
