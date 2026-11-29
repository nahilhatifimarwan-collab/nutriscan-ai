import {
  clampNum,
  decodeAndValidateUploadImage,
  guardEndpoint,
  parseAnalysisText,
  sanitizeText,
} from '../lib/security.js';
import { runVisionTask } from '../lib/ai-router.js';
import {
  buildVisionLabelSystemPrompt,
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
    rateScope: 'label',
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

    const { text } = await runVisionTask({
      systemPrompt: buildVisionLabelSystemPrompt(lang),
      userPrompt: `Read only the nutrition facts table on this label and return product_name, serving_size, calories, protein, carbs, sugars, fiber, fat, sat_fat, and sodium per serving in strict JSON (text in ${meta.languageName}).`,
      imageBase64: img.base64,
      mimeType: img.mimeType,
      temperature: 0.1,
      maxTokens: 1200,
    });

    const parsed = parseAnalysisText(text);
    const nutrition = {
      calories: clampNum(parsed?.calories, 0, 5000, 0),
      protein: clampNum(parsed?.protein, 0, 500, 1),
      carbs: clampNum(parsed?.carbs, 0, 500, 1),
      sugars: clampNum(parsed?.sugars, 0, 500, 1),
      fiber: clampNum(parsed?.fiber, 0, 500, 1),
      fat: clampNum(parsed?.fat, 0, 500, 1),
      satFat: clampNum(parsed?.sat_fat ?? parsed?.satFat, 0, 500, 1),
      sodium: clampNum(parsed?.sodium, 0, 10000, 1),
    };
    const productName = sanitizeText(parsed?.product_name, 90);
    const hasAnyValue = [nutrition.calories, nutrition.protein, nutrition.carbs, nutrition.fat].some((v) => v > 0);
    if (!hasAnyValue && !productName) {
      return res.status(422).json({
        error: { code: 'no_nutrition_label', message: 'No se pudo detectar información nutricional en la etiqueta.' },
      });
    }
    return res.status(200).json({
      productName: productName || meta.defaultProduct,
      servingSize: sanitizeText(parsed?.serving_size, 40) || meta.defaultServing,
      nutrition,
      source: meta.providerLabel,
    });
  } catch (err) {
    return sendAiError(res, err, 'label_failed', 'No se pudo leer la etiqueta.');
  }
}
