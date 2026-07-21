// // Major educational, necessary comment:
// Full list of valid first-argument values for pipeline(task, ...):

// Text / NLP
// - 'text-classification' (alias: 'sentiment-analysis' → maps to the same thing internally)
// - 'token-classification' (NER, POS tagging)
// - 'question-answering'
// - 'fill-mask'
// - 'text2text-generation' (e.g. translation, summarization models like T5)
// - 'text-generation'
// - 'zero-shot-classification'
// - 'feature-extraction' ← what you're using

// Audio
// - 'audio-classification'
// - 'zero-shot-audio-classification'
// - 'automatic-speech-recognition'
// - 'text-to-audio
// - 'text-to-audio'
// - 'text-to-speech'

// Vision
// - 'image-to-text' (captioning)
// - 'image-classification'
// - 'image-segmentation'
// - 'background-removal'
// - 'zero-shot-image-classification'
// - 'object-detection'
// - 'zero-shot-object-detection'
// - 'image-to-image'
// - 'depth-estimation'
// - 'image-feature-extraction' (image embeddings — the vision analog of what you're doing with text)

// Multimodal
// - 'document-question-answering'

// Notable detail: 'sentiment-analysis' is literally just an alias — internally the library does "sentiment-analysis": "text-classification" and dispatches to the exact same pipeline class. There's also a commented-out, not-yet-implemented 'vqa' (visual-question-answering) in the source, so that one doesn't work yet despite being referenced in the code.

// Passing anything outside this list throws Unsupported pipeline task: ${task}. Must be one of [...] — the library validates against this fixed set (SUPPORTED_TASKS), it's not free-form.


import express from 'express';
import { randomUUID } from 'crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { pipeline } from '@huggingface/transformers';
import { fetchTranscript, entriesToText, formatTimestamp, extractVideoId } from './transcript_core.js';

// --- semantic search helpers ---

let embedder = null;
const transcriptCache = new Map(); // video_id -> { entries, text }
const embeddingCache = new Map();  // video_id -> { chunks, embeddings }
const MAX_CACHE = 100;

function evictIfFull(cache) {
  if (cache.size >= MAX_CACHE) {
    cache.delete(cache.keys().next().value); // remove oldest (FIFO)
  }
}

async function getTranscript(videoId) {
  if (!transcriptCache.has(videoId)) {
    const { entries } = await fetchTranscript(videoId);
    evictIfFull(transcriptCache);
    transcriptCache.set(videoId, { entries, text: entriesToText(entries) });
  }
  return transcriptCache.get(videoId);
}

async function getEmbedder() {
  if (!embedder) {
    embedder = await pipeline('feature-extraction', 'Xenova/bge-base-en-v1.5', { dtype: 'fp32' });
  }
  return embedder;
}

//function chunkEntries(entries, windowSize = 8, stride = 4) {
function chunkEntries(entries, windowSize = 20, stride = 10) {
  const chunks = [];
  for (let i = 0; i < entries.length; i += stride) {
    const slice = entries.slice(i, Math.min(i + windowSize, entries.length));
    chunks.push({ offset: slice[0].offset, text: slice.map(e => e.text).join(' ') });
    if (i + windowSize >= entries.length) break;
  }
  return chunks;
}

function dotProduct(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

// --------------------------------

const PORT = 8080;
const app = express();
app.use(express.json());
app.use(express.static('htmlroot'));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, mcp-session-id, mcp-protocol-version, accept');
  res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

const sessions = new Map();

function makeServer() {
  const server = new McpServer({ name: 'yt-transcript', version: '1.0.0' });

  server.registerTool('get_transcript', {
    description: 'Fetch the transcript of a YouTube video',
    inputSchema: { video_id: z.string().describe('YouTube video ID, or a full YouTube URL (watch, youtu.be, embed, or shorts)') },
  }, async ({ video_id }) => {
    try {
      const videoId = extractVideoId(video_id);
      if (!videoId) return { content: [{ type: 'text', text: `Could not extract a video ID from "${video_id}".` }], isError: true };
      const { text } = await getTranscript(videoId);
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      return { content: [{ type: 'text', text: err.message }], isError: true };
    }
  });

  server.registerTool('search_transcript', {
    description: 'Semantically search a YouTube transcript by meaning. Returns the most relevant passages for the given query.',
    inputSchema: {
      video_id: z.string().describe('YouTube video ID, or a full YouTube URL (watch, youtu.be, embed, or shorts)'),
      query: z.string(),
      top_k: z.number().int().min(1).max(20).default(5),
    },
  }, async ({ video_id, query, top_k }) => {
    try {
      const videoId = extractVideoId(video_id);
      if (!videoId) return { content: [{ type: 'text', text: `Could not extract a video ID from "${video_id}".` }], isError: true };

      if (!embeddingCache.has(videoId)) {
        const { entries } = await getTranscript(videoId);
        const chunks = chunkEntries(entries);
        const embed = await getEmbedder();
        const result = await embed(chunks.map(c => c.text), { pooling: 'mean', normalize: true });
        evictIfFull(embeddingCache);
        embeddingCache.set(videoId, { chunks, embeddings: result.tolist() });
      }

      const { chunks, embeddings } = embeddingCache.get(videoId);
      const embed = await getEmbedder();
      const qResult = await embed([query], { pooling: 'mean', normalize: true });
      const queryVec = qResult.tolist()[0];

      const ranked = chunks
        .map((chunk, i) => ({ ...chunk, score: dotProduct(queryVec, embeddings[i]) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, top_k);

      const text = ranked
        .map((c, i) => `[${i + 1}] ${formatTimestamp(c.offset)}  score=${c.score.toFixed(3)}\n${c.text}`)
        .join('\n\n');

      return { content: [{ type: 'text', text }] };
    } catch (err) {
      return { content: [{ type: 'text', text: err.message }], isError: true };
    }
  });

  return server;
}

app.post('/mcp', async (req, res) => {
  const sid = req.headers['mcp-session-id'];
  
  //console.log(`req.headers: ${JSON.stringify(req.headers)}`)
  let transport = sessions.get(sid);
  //console.log(`transport: ${JSON.stringify(transport)}`)
  if (!transport) {
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => sessions.set(id, transport),
    });
    transport.onclose = () => sessions.delete(transport.sessionId);
    await makeServer().connect(transport);
  }
  await transport.handleRequest(req, res, req.body);

});

app.get('/mcp', async (req, res) => {
  const transport = sessions.get(req.headers['mcp-session-id']);
  if (!transport) return res.status(400).end();
  await transport.handleRequest(req, res);
});

app.delete('/mcp', async (req, res) => {
  const transport = sessions.get(req.headers['mcp-session-id']);
  if (transport) { await transport.close(); sessions.delete(transport.sessionId); }
  res.status(200).end();
});

// Uncomment to pre-warm the embedding model at startup so the first search request is instant.
app.listen(PORT, async () => {
  console.log(`MCP server on http://localhost:${PORT}/mcp`);
  await getEmbedder();
  console.log('Embedding model ready.');
});

// app.listen(PORT, () => console.log(`MCP server on http://localhost:${PORT}/mcp`));
