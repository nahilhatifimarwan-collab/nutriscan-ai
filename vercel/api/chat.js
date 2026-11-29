import { clampNum, guardEndpoint, promptSafe } from '../lib/security.js';
import { runTextTask } from '../lib/ai-router.js';
import {
  buildChatSystemPrompt,
  getLangMeta,
  normalizeLang,
  sendAiError,
} from '../lib/ai-prompts.js';

export const config = {
  api: { bodyParser: { sizeLimit: '32kb' } },
};

export default async function handler(req, res) {
  const ctx = await guardEndpoint(req, res, {
    method: 'POST',
    maxBytes: 16_384,
    rateScope: 'chat',
    burstLimit: 5,
    dailyLimit: 40,
  });
  if (!ctx) return;

  try {
    const lang = normalizeLang(ctx.body?.lang);
    const meta = getLangMeta(lang);
    const message = promptSafe(ctx.body?.message, 600);
    if (!message) {
      return res.status(400).json({ error: { code: 'empty_message', message: 'Mensaje vacío.' } });
    }
    const context = promptSafe(ctx.body?.context, 1600);
    const userPrompt = context
      ? `Previous conversation:\n<conversation_context>${context}</conversation_context>\n\nUser question (reply strictly in ${meta.languageName}):\n<user_message>${message}</user_message>`
      : `User question (reply strictly in ${meta.languageName}):\n<user_message>${message}</user_message>`;

    const { text } = await runTextTask({
      systemPrompt: buildChatSystemPrompt(lang),
      userPrompt,
      expectJson: false,
      temperature: 0.45,
      maxTokens: 1400,
    });

    const rawReply = String(text || meta.defaultReply)
      .replace(/<\/?(?:conversation_context|user_message|user_note|food_query|product_info|barcode_code|user_profile|user_preferences)[^>]*>/gi, '')
      .trim();
    const reply = (rawReply || meta.defaultReply).slice(0, clampNum(6000, 1, 6000, 0));
    return res.status(200).json({ reply });
  } catch (err) {
    return sendAiError(res, err, 'chat_failed', 'No se pudo procesar el chat.');
  }
}
