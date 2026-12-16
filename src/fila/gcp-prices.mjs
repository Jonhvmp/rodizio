// Vertex AI public list prices in USD per million tokens, global endpoint, before credits.
// Claude: https://cloud.google.com/model-garden/partner-models/pricing (read 2026-12-15)
// Gemini: https://cloud.google.com/vertex-ai/generative-ai/pricing (read 2026-12-15)
// Regional and multi-region endpoints cost 10% more, except where noted.
// Arithmetic follows ergo-ledger.mjs: nanodollars, rounded up per request.

export const PRICES_READ = '2026-12-15';
export const isGcp = id => typeof id === 'string' && id.startsWith('gcp:');
const claude = (input, output, write5m, write1h, cached) => ({ input, output, write5m, write1h, cached });
const gemini = (input, cached, output) => ({ input, cached, output });

// Each model lists its prices in date order. An entry applies from its UTC date onward.
const TABLE = {
  'claude-fable-5-2': [{ rates: claude(8, 40, 10, 16, 0.20) }],
  'claude-opus-5-5': [{ rates: claude(4, 20, 5, 8, 0.20) }],
  'claude-opus-5': [{ rates: claude(5, 25, 6.25, 10, 0.50) }],
  'claude-sonnet-5-5': [{ rates: claude(2, 10, 2.5, 4, 0.10) }],
  'claude-sonnet-5': [{ rates: claude(2, 10, 2.5, 4, 0.20) }],
  // Above 100K input tokens the whole request moves to the second tier.
  'claude-haiku-5-5': [{ rates: { ...claude(0.10, 0.50, 0.125, 0.20, 0.01),
    above: { tokens: 100_000, ...claude(0.50, 2.50, 0.625, 1.00, 0.05) } } }],
  'gemini-4-neon': [{ rates: gemini(3, 0.15, 15) }],
  'gemini-3.8-flash': [{ rates: gemini(0.75, 0.075, 3.75) }, { from: '2027-01-01', rates: gemini(1.5, 0.15, 7.5) }],
  'gemini-3.5-flash': [{ rates: gemini(1.5, 0.15, 9) }],
  // Gemini 2.5 has no regional premium on the page.
  'gemini-2.5-pro': [{ regional: 1, rates: { ...gemini(1.25, 0.125, 10), above: { tokens: 200_000, ...gemini(2.5, 0.25, 15) } } }],
  'gemini-2.5-flash': [{ regional: 1, rates: gemini(0.30, 0.03, 2.5) }],
};

export const MODELS = Object.keys(TABLE);
export const LIMITS = {
  // Claude Code asks for 128K output tokens; the proxy lowers the ceiling to keep each hold small.
  claude: { input: 1_000_000, output: 64_000, hold: 64_000 },
  // Gemini thinking tokens are billed as output, so the hold covers twice the visible ceiling.
  gemini: { input: 1_048_576, output: 65_536, hold: 131_072 },
};
// Tool use system prompts the provider adds on top of the payload.
const OVERHEAD = 16_384;
const KEYS = ['input', 'cached', 'write5m', 'write1h', 'output'];

export function family(model) {
  if (typeof model !== 'string' || !/^(claude|gemini)-[a-z0-9][a-z0-9.@-]{0,62}$/.test(model))
    throw new Error('Informe um modelo Claude ou Gemini da Vertex, por exemplo claude-opus-5-5 ou gemini-3.8-flash.');
  return model.split('-')[0];
}

// Custom prices for a model outside the table. Missing cache prices default to the costliest known one.
export function customRates(value, kind) {
  if (value == null) return undefined;
  const ok = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1000;
  if (typeof value !== 'object' || !ok(value.input) || !ok(value.output) ||
      Object.keys(value).some(k => !KEYS.includes(k) || !ok(value[k])))
    throw new Error('Preços próprios em US$ por milhão de tokens: input e output obrigatórios, cached, write5m e write1h opcionais.');
  const { input, output } = value;
  return kind === 'claude'
    ? { input, output, cached: value.cached ?? input, write5m: value.write5m ?? input * 2, write1h: value.write1h ?? input * 2 }
    : { input, output, cached: value.cached ?? input };
}

const scale = (rates, k) => Object.fromEntries(Object.entries(rates).map(([key, v]) =>
  [key, key === 'above' ? { ...scale(v, k), tokens: v.tokens } : key === 'tokens' ? v : v * k]));

export function ratesFor(model, region, at = Date.now(), custom) {
  const kind = family(model);
  if (custom) return customRates(custom, kind);
  const entries = TABLE[model];
  if (!entries) throw new Error('Modelo sem preço conhecido. Cadastre com --precos ou escolha um de: ' + MODELS.join(', ') + '.');
  const day = new Date(at).toISOString().slice(0, 10);
  const entry = entries.findLast(e => !e.from || e.from <= day);
  return scale(entry.rates, region === 'global' ? 1 : entry.regional ?? 1.1);
}

function tier(rates, tokens) {
  return rates.above && tokens > rates.above.tokens ? rates.above : rates;
}

// counts: fresh input, cached reads, cache writes (5 min and 1 h), output and the prompt size for the tier.
export function costNano(rates, { input = 0, cached = 0, write5m = 0, write1h = 0, output = 0, prompt }) {
  const r = tier(rates, prompt ?? input + cached + write5m + write1h);
  // Tokens times US$ per million gives micro-dollars; times 1000 gives nanodollars.
  const micro = input * r.input + cached * r.cached + write5m * (r.write5m ?? r.input) +
    write1h * (r.write1h ?? r.input) + output * r.output;
  return Math.ceil(micro * 1000 - 1e-6);
}

// Upper bound for one request. A token takes at least one byte of the JSON payload,
// except in PDFs, which the providers expand into page images and text.
export function holdNano(rates, kind, { bytes, pdf = false }) {
  const limit = LIMITS[kind];
  const input = pdf ? limit.input : Math.min(limit.input, bytes + OVERHEAD);
  const top = [rates, rates.above].filter(Boolean);
  const inputRate = Math.max(...top.flatMap(r => [r.input, r.write5m ?? 0, r.write1h ?? 0]));
  const outputRate = Math.max(...top.map(r => r.output));
  const cent = 10_000_000;
  return Math.ceil((input * inputRate + limit.hold * outputRate) * 1000 / cent) * cent;
}
