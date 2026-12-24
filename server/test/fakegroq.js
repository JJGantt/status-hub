'use strict';
// Preloaded into a test hub (NODE_OPTIONS=--require): Groq answers every clip with FAKE_WORDS.
const real = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith('https://api.groq.com/')) return real(url, opts);
  const text = process.env.FAKE_WORDS || '';
  if (opts.body.get('response_format') === 'text') return new Response(text);
  return new Response(JSON.stringify({ text, segments: [{ text, start: 0, end: 1, no_speech_prob: 0, avg_logprob: -0.1 }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
};
