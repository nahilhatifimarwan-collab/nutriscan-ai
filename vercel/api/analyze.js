import {
  decodeAndValidateUploadImage,
  guardEndpoint,
  normalizeAnalysis,
  parseAnalysisText,
  promptSafe,
  sumTotals,
} from '../lib/security.js';
import { runVisionTask } from '../lib/ai-router.js';
import {
  buildVisionMealSystemPrompt,
  getLangMeta,
  normalizeLang,
  sendAiError,
} from '../lib/ai-prompts.js';

export const config = {
  api: { bodyParser: { sizeLimit: '1.5mb' } },
};

export default async function handler(req, res) {
  const ctx = await guardEndpoint(req, res, {
    method: 'POST',
    maxBytes: 1_572_864,
    rateScope: 'analyze',
    burstLimit: 5,
    dailyLimit: 40,
  });
  if (!ctx) return;

  try {
    const img = decodeAndValidateUploadImage(ctx.body?.image, ctx.body?.mimeType);
    if (!img.ok) {
      return res.status(img.status).json({ error: { code: img.code, message: img.message } });
    }

    const lang = normalizeLang(ctx.body?.lang);
    const meta = getLangMeta(lang);
    const note = promptSafe(ctx.body?.note, 300);
    const userPrompt = note
      ? `Analyze this meal photograph and estimate visible foods, edible grams, and real macros for that portion in strict JSON in ${meta.languageName}. User descriptive note: <user_note>${note}</user_note>.`
      : `Analyze this meal photograph and return visible foods, estimated grams, and real nutritional values for each item in strict JSON in ${meta.languageName}.`;

    const { text } = await runVisionTask({
      systemPrompt: buildVisionMealSystemPrompt(lang),
      userPrompt,
      imageBase64: img.base64,
      mimeType: img.mimeType,
      temperature: 0.2,
      maxTokens: 2400,
    });

    const analysis = normalizeAnalysis(parseAnalysisText(text), lang);
    const items = analysis.items;
    const totals = sumTotals(items);
    const matched = items.filter((item) => item.nutritionStatus === 'matched').length;

    return res.status(200).json({
      meal: {
        name: analysis.mealName,
        mealType: analysis.mealType,
        confidence: analysis.confidence,
        summary: analysis.summary,
        note,
        items,
        totals,
      },
      meta: {
        nutritionProvider: meta.providerLabel,
        matchedItems: matched,
        totalItems: items.length,
        imageMime: img.mimeType,
        analyzedAt: new Date().toISOString(),
        disclaimer: meta.analyzeDisclaimer,
      },
    });
  } catch (err) {
    return sendAiError(res, err, 'analyze_failed', 'No se pudo analizar la fotografía.');
  }
}
