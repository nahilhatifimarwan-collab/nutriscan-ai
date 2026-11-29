import {
  clampNum,
  guardEndpoint,
  normalizeCoachPlan,
  parseAnalysisText,
  parseCoachRequest,
  promptSafe,
} from '../lib/security.js';
import { runTextTask } from '../lib/ai-router.js';
import {
  buildCoachSystemPrompt,
  getLangMeta,
  normalizeLang,
  sendAiError,
} from '../lib/ai-prompts.js';

export const config = {
  api: { bodyParser: { sizeLimit: '64kb' } },
};

export default async function handler(req, res) {
  const ctx = await guardEndpoint(req, res, {
    method: 'POST',
    maxBytes: 65_536,
    rateScope: 'coach',
    burstLimit: 5,
    dailyLimit: 30,
  });
  if (!ctx) return;

  try {
    const lang = normalizeLang(ctx.body?.lang);
    const meta = getLangMeta(lang);
    const { userProfile, currentDailyDeficit, dailyGoals, planType, notes } = parseCoachRequest(ctx.body);
    const safeNotes = promptSafe(notes, 200);
    const safeProfile = {
      ...userProfile,
      name: promptSafe(userProfile.name, 40),
    };
    const prompt = [
      `<user_profile>${JSON.stringify(safeProfile)}</user_profile>`,
      `Targets: ${clampNum(dailyGoals.calories, 800, 6000, 0)} kcal; protein ${clampNum(dailyGoals.protein, 10, 400, 0)} g; carbs ${clampNum(dailyGoals.carbs, 10, 700, 0)} g; fat ${clampNum(dailyGoals.fat, 10, 300, 0)} g. Base: ${clampNum(currentDailyDeficit, -3000, 6000, 0)} kcal.`,
      safeNotes ? `Preferences: <user_preferences>${safeNotes}</user_preferences>.` : '',
      planType === 'training' ? 'Prioritize training and include a brief nutrition guide.' : '',
      planType === 'nutrition' ? 'Prioritize weekly meal plan and include a brief workout routine.' : '',
      `Generate nutrition.days (7 days, 4 meals/day) and weeklyPlan (sessions with sets, reps, rest, notes, cardio). Write EVERY text string strictly in ${meta.languageName}. Return JSON only.`,
    ].filter(Boolean).join(' ');

    const { text } = await runTextTask({
      systemPrompt: buildCoachSystemPrompt(lang),
      userPrompt: prompt,
      expectJson: true,
      temperature: 0.4,
      maxTokens: 5500,
    });

    const plan = normalizeCoachPlan(parseAnalysisText(text), { goals: dailyGoals, lang });

    return res.status(200).json({
      summary: plan.summary,
      coachAdvice: plan.coachAdvice,
      nutrition: plan.nutrition,
      weeklyPlan: plan.weeklyPlan,
      meta: { disclaimer: meta.coachDisclaimer },
    });
  } catch (err) {
    return sendAiError(res, err, 'coach_failed', 'No se pudo generar el plan.');
  }
}
