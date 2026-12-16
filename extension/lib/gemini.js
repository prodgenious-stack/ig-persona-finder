const API = "https://generativelanguage.googleapis.com/v1beta";

// USD per 1M tokens (paid tier, standard), from ai.google.dev/gemini-api/docs/pricing (checked 2026-10-29).
// Used only for the cost estimate shown in the dashboard. Unknown models show tokens without a price.
const PRICES = {
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.5 },
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75 },
  "gemini-embedding-001": { input: 0.15, output: 0 },
  "gemini-embedding-2": { input: 0.2, output: 0 },
};

export function estimateCost(usage) {
  let total = 0;
  for (const [model, u] of Object.entries(usage?.byModel || {})) {
    const p = PRICES[model];
    if (!p) return null;
    total += (u.input * p.input + u.output * p.output) / 1e6;
  }
  return total;
}

export class Gemini {
  constructor({ key, model, embedModel }) {
    if (!key) throw new Error("No Gemini API key. Add it in Settings or run scripts/sync-key.sh.");
    this.key = key;
    this.model = model;
    this.embedModel = embedModel;
    this.usage = null; // set by the pipeline to the run's usage object so totals persist
  }

  track(model, input, output) {
    if (!this.usage) return;
    const m = (this.usage.byModel[model] ||= { calls: 0, input: 0, output: 0 });
    m.calls++;
    m.input += input || 0;
    m.output += output || 0;
  }

  async post(path, body, attempts = 4) {
    for (let attempt = 0; ; attempt++) {
      let resp;
      try {
        resp = await fetch(`${API}/${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": this.key },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(90000), // a stalled request is retried instead of hanging the run
        });
      } catch (e) {
        if (attempt === attempts - 1) throw new Error(`Gemini didn't respond: ${e.message}`);
        await new Promise((r) => setTimeout(r, 5000 * 2 ** attempt));
        continue;
      }
      if (resp.ok) return resp.json();
      const retryable = resp.status === 429 || resp.status >= 500;
      if (!retryable || attempt === attempts - 1) {
        throw new Error(`Gemini ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
      }
      await new Promise((r) => setTimeout(r, 5000 * 2 ** attempt));
    }
  }

  /** Generate JSON matching `schema` (JSON Schema). `parts` may mix strings and images ({mimeType, data}). */
  async json(parts, schema) {
    const contentParts = (Array.isArray(parts) ? parts : [parts]).map((p) =>
      typeof p === "string" ? { text: p } : { inline_data: { mime_type: p.mimeType, data: p.data } });
    const generationConfig = { responseMimeType: "application/json", responseJsonSchema: schema, temperature: 0.2 };
    // Thinking tokens are billed as output and these are simple classification tasks.
    // Flash-Lite models don't think by default; full Flash models need it switched off.
    if (!this.model.includes("lite")) generationConfig.thinkingConfig = { thinkingBudget: 0 };
    // Low resolution: ~270 tokens per image instead of ~1,100, plenty to tell what a post is about.
    // Images only: PDFs keep full resolution so small print in a brief stays readable.
    if (contentParts.some((p) => p.inline_data?.mime_type.startsWith("image/"))) generationConfig.mediaResolution = "MEDIA_RESOLUTION_LOW";

    const resp = await this.post(`models/${this.model}:generateContent`, {
      contents: [{ role: "user", parts: contentParts }],
      generationConfig,
    });
    const u = resp.usageMetadata || {};
    this.track(this.model, u.promptTokenCount, (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0));

    const text = (resp.candidates?.[0]?.content?.parts || [])
      .filter((p) => p.text && !p.thought)
      .map((p) => p.text)
      .join("");
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Gemini returned unparseable output: ${text.slice(0, 200)}`);
    }
  }

  async embed(texts, taskType) {
    const out = [];
    for (let i = 0; i < texts.length; i += 100) {
      const batch = texts.slice(i, i + 100).map((t) => (t || " ").slice(0, 1000));
      const resp = await this.post(`models/${this.embedModel}:batchEmbedContents`, {
        requests: batch.map((t) => ({ model: `models/${this.embedModel}`, content: { parts: [{ text: t }] }, taskType })),
      });
      out.push(...resp.embeddings.map((e) => e.values));
      // The batch endpoint doesn't report usage; ~4 characters per token is close enough for an estimate.
      this.track(this.embedModel, Math.ceil(batch.join("").length / 4), 0);
    }
    return out;
  }
}
