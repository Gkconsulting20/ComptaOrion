import { Router } from 'express';

// Pas de SDK OpenAI (28 nov. 2026) : le SDK (~10 Mo sur disque, ~265 Ko
// dans le bundle + node-fetch/whatwg-url/tr46 ~400 Ko) ne servait qu'à UN
// appel chat.completions. Un fetch() direct vers l'API OpenAI suffit et
// allège le Worker. L'assistant reste désactivé en production
// (AI_ENABLED=false).
const router = Router();

const AI_ENABLED = process.env.AI_ENABLED === 'true';
const apiKey = process.env.AI_INTEGRATIONS_OPENAI_API_KEY || process.env.OPENAI_API_KEY;
const openaiBaseUrl = (process.env.AI_INTEGRATIONS_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');

if (AI_ENABLED && apiKey) {
  console.log('✅ Assistant IA configuré (API OpenAI directe)');
} else if (AI_ENABLED) {
  console.log('⚠️  OPENAI_API_KEY non configurée - L\'assistant IA sera désactivé');
} else {
  console.log('ℹ️  Assistant IA désactivé');
}

async function callOpenAIChat(messages) {
  const response = await fetch(`${openaiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages,
      temperature: 0.7,
      max_tokens: 1000,
    }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`OpenAI : HTTP ${response.status} ${detail}`.trim());
  }
  return response.json();
}

router.use((req, res, next) => {
  if (!AI_ENABLED) {
    return res.status(404).json({ error: 'Fonctionnalité non disponible' });
  }
  next();
});

router.post('/chat', async (req, res) => {
  try {
    if (!apiKey) {
      return res.status(503).json({
        error: 'L\'assistant IA n\'est pas configuré. Veuillez ajouter OPENAI_API_KEY dans les variables d\'environnement.'
      });
    }

    const { message, conversationHistory = [] } = req.body;
    const { entrepriseId } = req;

    if (!message) {
      return res.status(400).json({ error: 'Message requis' });
    }

    const systemPrompt = `Tu es un assistant intelligent pour ComptaOrion, un ERP africain.
Tu aides les utilisateurs avec:
- La comptabilité (SYSCOHADA, IFRS, PCG)
- La gestion des clients et fournisseurs
- La gestion des stocks et inventaires
- La trésorerie et les paiements

Réponds en français de manière claire, concise et professionnelle.
Si tu ne connais pas la réponse, dis-le honnêtement.`;

    const messages = [
      { role: 'system', content: systemPrompt },
      ...conversationHistory,
      { role: 'user', content: message }
    ];

    const completion = await callOpenAIChat(messages);

    const assistantMessage = completion.choices[0].message.content;

    res.json({
      success: true,
      message: assistantMessage,
      usage: completion.usage
    });

  } catch (error) {
    console.error('Erreur IA Assistant:', error);
    res.status(500).json({ 
      error: 'Erreur lors de la communication avec l\'assistant IA',
      details: error.message 
    });
  }
});

router.get('/suggestions', async (req, res) => {
  try {
    const suggestions = [
      "Comment créer une facture client ?",
      "Explique-moi le système SYSCOHADA",
      "Quelle est la différence entre débit et crédit ?",
      "Comment faire un rapprochement bancaire ?"
    ];

    res.json({ success: true, suggestions });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
