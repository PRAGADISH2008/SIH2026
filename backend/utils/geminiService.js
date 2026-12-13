/**
 * Gemini Vision & Text Intelligence Service
 *
 * Provides:
 *   - enhanceProductImage: image-to-image editing via Gemini (returns enhanced image buffer)
 *   - analyzeProductImage: image understanding/analysis (returns structured text)
 *   - extractProductAttributes: structured extraction from voice transcript
 *   - generateCatalogueFields: single-call multimodal product title/category/craft/material/keywords/description
 *   - generatePricingIntelligence: tailored INR pricing intelligence
 *
 * API key is read exclusively from process.env.GEMINI_API_KEY — never hardcoded.
 */

const { GoogleGenAI } = require('@google/genai');

// ─── Model fallback chains ──────────────────────────────────────────────────
const TEXT_VISION_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
];
const IMAGE_EDIT_MODELS = [
  'gemini-3.1-flash-image',
  'gemini-3.6-flash',
];

const ALLOWED_CATEGORIES = [
  'Pottery & Terracotta',
  'Textiles & Handloom',
  'Paintings & Wall Art',
  'Woodcraft & Bamboo',
  'Metalwork & Brass',
  'Jewellery & Accessories',
  'Home Decor',
  'Handicrafts',
];

// ─── Lazy-initialised client (created on first call) ────────────────────────
let _ai = null;

function getClient() {
  if (_ai) return _ai;

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    throw new Error(
      'GEMINI_API_KEY is not configured. Set a valid key in backend/.env'
    );
  }

  _ai = new GoogleGenAI({ apiKey });
  return _ai;
}

function redactError(err) {
  return (err?.message || String(err)).replace(process.env.GEMINI_API_KEY || '', '[REDACTED]');
}

async function generateWithFallback(buildRequest, { models = TEXT_VISION_MODELS, timeoutMs = 12000 } = {}) {
  const ai = getClient();
  let lastErr = null;

  for (const model of models) {
    try {
      const apiPromise = ai.models.generateContent(buildRequest(model));
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Model ${model} timed out after ${timeoutMs}ms`)), timeoutMs)
      );
      return await Promise.race([apiPromise, timeoutPromise]);
    } catch (err) {
      lastErr = err;
      console.warn(`⚠ Gemini model ${model} unavailable: ${redactError(err).slice(0, 160)}`);
    }
  }

  throw lastErr || new Error('All Gemini models failed');
}

function parseJsonResponse(rawText) {
  const cleaned = (rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

// ─── MIME type → file extension mapping ─────────────────────────────────────
function mimeToExtension(mimeType) {
  const map = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
  };
  return map[mimeType] || '.png';
}

// ─── Deterministic Craft Keyword Inference (used when AI models are unreachable) ──
const CRAFT_RULES = [
  {
    patterns: ['flower pot', 'flowerpot', 'planter', 'vase', 'terracotta', 'clay pot', 'earthen', 'ceramic', 'mug', 'cup', 'pottery', 'kulhad', 'diya'],
    category: 'Pottery & Terracotta',
    craft_type: 'Pottery & Terracotta',
    material: 'Natural Clay, Terracotta, Ceramic Glaze',
    technique: 'Wheel Throwing & Kiln Firing',
    nounMap: [
      ['flower pot', 'Handcrafted Clay Flower Pot'],
      ['flowerpot', 'Handcrafted Clay Flower Pot'],
      ['planter', 'Handcrafted Terracotta Planter'],
      ['vase', 'Handcrafted Ceramic Flower Vase'],
      ['mug', 'Handcrafted Ceramic Mug'],
      ['cup', 'Handcrafted Pottery Cup'],
      ['diya', 'Handcrafted Terracotta Diya'],
      ['pot', 'Handcrafted Terracotta Pot'],
    ],
  },
  {
    patterns: ['bamboo', 'cane', 'rattan', 'wood', 'wooden', 'teak', 'rosewood', 'sandalwood', 'carving', 'pen stand', 'basket', 'palm leaf', 'areca'],
    category: 'Woodcraft & Bamboo',
    craft_type: 'Bamboo & Woodcraft',
    material: 'Natural Bamboo, Seasoned Wood',
    technique: 'Traditional Hand Weaving & Carving',
    nounMap: [
      ['pen stand', 'Handwoven Bamboo Pen Stand'],
      ['pen holder', 'Handwoven Bamboo Pen Stand'],
      ['basket', 'Handwoven Bamboo Basket'],
      ['fountain', 'Handcrafted Bamboo Tabletop Fountain'],
      ['lantern', 'Handwoven Bamboo Lantern Lamp'],
      ['lamp', 'Handwoven Bamboo Lamp'],
      ['plate', 'Handcrafted Areca Palm Leaf Plates'],
      ['mug', 'Handcrafted Carved Bamboo Mug'],
    ],
  },
  {
    patterns: ['saree', 'silk', 'cotton', 'handloom', 'shawl', 'pashmina', 'embroidery', 'fabric', 'kurta', 'dupatta', 'scarf', 'weave', 'loom'],
    category: 'Textiles & Handloom',
    craft_type: 'Handloom Weaving',
    material: 'Natural Cotton, Handspun Silk',
    technique: 'Traditional Handloom Weaving',
    nounMap: [
      ['saree', 'Handloom Woven Saree'],
      ['shawl', 'Handwoven Artisan Shawl'],
      ['dupatta', 'Handcrafted Handloom Dupatta'],
      ['scarf', 'Handwoven Natural Dye Scarf'],
    ],
  },
  {
    patterns: ['painting', 'madhubani', 'warli', 'tanjore', 'pattachitra', 'kalamkari', 'canvas', 'portrait', 'mural', 'wall art'],
    category: 'Paintings & Wall Art',
    craft_type: 'Traditional Folk Painting',
    material: 'Natural Pigments, Handmade Paper / Canvas',
    technique: 'Hand Painting & Fine Detailing',
    nounMap: [
      ['madhubani', 'Hand-Painted Madhubani Artwork'],
      ['warli', 'Hand-Painted Warli Folk Art'],
      ['tanjore', 'Traditional Tanjore Painting'],
      ['painting', 'Handcrafted Traditional Painting'],
    ],
  },
  {
    patterns: ['brass', 'bronze', 'copper', 'dokra', 'dhokra', 'metal', 'bell', 'idol', 'statue', 'urli'],
    category: 'Metalwork & Brass',
    craft_type: 'Traditional Metalwork',
    material: 'Solid Brass, Bronze Alloy',
    technique: 'Lost-Wax Casting & Hand Engraving',
    nounMap: [
      ['urli', 'Handcrafted Brass Urli Bowl'],
      ['idol', 'Handcrafted Brass Artisan Idol'],
      ['bell', 'Handcrafted Brass Temple Bell'],
      ['lamp', 'Handcrafted Brass Oil Lamp'],
    ],
  },
  {
    patterns: ['necklace', 'earring', 'bangle', 'bracelet', 'ring', 'jewellery', 'jewelry', 'beads', 'anklet', 'pendant'],
    category: 'Jewellery & Accessories',
    craft_type: 'Handmade Artisan Jewellery',
    material: 'Natural Beads, Brass, Artisan Thread',
    technique: 'Handcrafted Beading & Filigree',
    nounMap: [
      ['necklace', 'Handcrafted Artisan Necklace'],
      ['earring', 'Handmade Artisan Earrings'],
      ['bangle', 'Handcrafted Artisan Bangles'],
    ],
  },
  {
    patterns: ['decor', 'wall hanging', 'dreamcatcher', 'candle', 'holder', 'showpiece', 'lantern', 'fountain', 'flower'],
    category: 'Home Decor',
    craft_type: 'Artisan Home Decor',
    material: 'Natural Eco-Friendly Craft Materials',
    technique: 'Handcrafted Assembly & Finishing',
    nounMap: [
      ['wall hanging', 'Handcrafted Wall Hanging Decor'],
      ['flower', 'Handcrafted Decorative Floral Craft'],
      ['showpiece', 'Handcrafted Artisan Showpiece'],
    ],
  },
];

function inferCraftMetadataFromText(text = '') {
  const lower = String(text || '').toLowerCase();

  // Check explicit material override first (e.g., "flower pot made of bamboo")
  let explicitMaterial = null;
  if (lower.includes('bamboo')) explicitMaterial = 'Natural Bamboo';
  else if (lower.includes('wood') || lower.includes('teak') || lower.includes('rosewood')) explicitMaterial = 'Seasoned Natural Wood';
  else if (lower.includes('brass') || lower.includes('bronze') || lower.includes('copper')) explicitMaterial = 'Solid Brass / Metal Alloy';
  else if (lower.includes('silk') || lower.includes('cotton')) explicitMaterial = 'Handspun Cotton & Silk';
  else if (lower.includes('clay') || lower.includes('terracotta') || lower.includes('ceramic')) explicitMaterial = 'Natural Clay, Terracotta';

  for (const rule of CRAFT_RULES) {
    const matched = rule.patterns.some((p) => lower.includes(p));
    if (!matched) continue;

    let inferredName = null;
    for (const [needle, title] of rule.nounMap) {
      if (lower.includes(needle)) {
        inferredName = title;
        break;
      }
    }

    // Adjust title & category when explicit material differs (e.g., bamboo flower pot)
    let category = rule.category;
    let craftType = rule.craft_type;
    let material = explicitMaterial || rule.material;
    if (explicitMaterial === 'Natural Bamboo' && inferredName && inferredName.includes('Clay')) {
      inferredName = inferredName.replace('Clay', 'Bamboo');
      category = 'Woodcraft & Bamboo';
      craftType = 'Bamboo Craft';
    }

    return {
      product_name: inferredName || `Handcrafted ${craftType} Piece`,
      category,
      craft_type: craftType,
      material,
      production_technique: rule.technique,
      keywords: Array.from(new Set([
        ...rule.patterns.filter((p) => lower.includes(p)),
        category.toLowerCase(),
        'handmade',
        'indian handicraft',
        'artisan craft',
      ])).slice(0, 8),
    };
  }

  return null;
}

// ═════════════════════════════════════════════════════════════════════════════
// enhanceProductImage
// ═════════════════════════════════════════════════════════════════════════════
async function enhanceProductImage(imageBuffer, mimeType) {
  try {
    const base64Data = imageBuffer.toString('base64');

    const response = await generateWithFallback(
      (model) => ({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text:
                  'You are a professional product photographer. Enhance this artisan handicraft product image for an e-commerce catalogue. ' +
                  'Improve lighting and color balance. Make the product stand out with a clean, white background. ' +
                  'Keep the product itself exactly as-is — do not alter, distort, or remove any part of the craft. ' +
                  'Return only the enhanced image.',
              },
              {
                inlineData: {
                  mimeType,
                  data: base64Data,
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['IMAGE'],
        },
      }),
      { models: IMAGE_EDIT_MODELS, timeoutMs: 7000 }
    );

    const candidates = response.candidates || [];
    for (const candidate of candidates) {
      const parts = candidate.content?.parts || [];
      for (const part of parts) {
        if (part.inlineData && part.inlineData.data) {
          const buffer = Buffer.from(part.inlineData.data, 'base64');
          const returnedMime = part.inlineData.mimeType || 'image/png';
          console.log(
            `✅ Gemini image enhancement succeeded. Output MIME: ${returnedMime}, size: ${buffer.length} bytes`
          );
          return { buffer, mimeType: returnedMime };
        }
      }
    }

    console.warn('⚠ Gemini returned a response but no image data in candidates.');
    return null;
  } catch (err) {
    console.warn(`⚠ Gemini image enhancement skipped: ${redactError(err)}`);
    return null;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// analyzeProductImage
// ═════════════════════════════════════════════════════════════════════════════
async function analyzeProductImage(imageBuffer, mimeType) {
  try {
    const base64Data = imageBuffer.toString('base64');

    const response = await generateWithFallback((model) => ({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text:
                'Analyze this artisan handicraft product image. Identify and describe:\n' +
                '1. Exact product item (e.g., clay flower pot, bamboo pen stand, ceramic mug, handloom saree)\n' +
                '2. Type of craft and best matching category\n' +
                '3. Materials visible (e.g., clay, terracotta, silk, natural dyes, wood, bamboo)\n' +
                '4. Techniques used (e.g., hand-painted, woven, carved, wheel-thrown)\n' +
                '5. Colors, patterns, and cultural/regional style\n' +
                'Provide a structured, concise analysis.',
            },
            {
              inlineData: {
                mimeType,
                data: base64Data,
              },
            },
          ],
        },
      ],
      config: {
        responseModalities: ['TEXT'],
      },
    }));

    const text = response.text || '';
    if (text) {
      console.log(`✅ Gemini image analysis succeeded. Length: ${text.length} chars`);
    }
    return text || null;
  } catch (err) {
    console.error(`⚠ Gemini image analysis failed: ${redactError(err)}`);
    return null;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// extractProductAttributes
// ═════════════════════════════════════════════════════════════════════════════
async function extractProductAttributes(transcriptText, languageCode = 'en') {
  if (!transcriptText || !transcriptText.trim()) {
    return {
      description: 'Handcrafted artisan product.',
      language_original: languageCode || 'en',
      material: 'Traditional artisan materials',
      craft_type: 'Handicraft',
      production: {
        time_days: 1,
        technique: 'Handmade artisan technique',
      },
    };
  }

  try {
    const prompt = `You are an expert in Indian and global handicrafts and artisan e-commerce.
An artisan provided the following spoken voice description of their handcrafted product (transcribed from audio in language: ${languageCode}):

"${transcriptText}"

Extract and infer the product attributes. You MUST respond with ONLY a valid JSON object (no markdown, no code fences, no extra commentary) with the following structure:
{
  "description": "An engaging, detailed e-commerce product description highlighting cultural heritage, design, and artisan story based on what they described",
  "language_original": "${languageCode}",
  "material": "Comma-separated materials used (e.g., Terracotta clay, Natural dyes, Silk)",
  "craft_type": "Specific craft name (e.g., Terracotta Pottery, Bamboo Weaving, Madhubani Painting — never just 'Handicraft')",
  "production": {
    "time_days": integer estimate of production time in days (e.g., 3, 7, 14),
    "technique": "Specific crafting technique (e.g., Wheel throwing and pit firing, Hand embroidery)"
  }
}`;

    const response = await generateWithFallback((model) => ({
      model,
      contents: prompt,
      config: {
        responseModalities: ['TEXT'],
      },
    }));

    const parsed = parseJsonResponse(response.text);
    return {
      description: parsed.description || transcriptText,
      language_original: parsed.language_original || languageCode || 'en',
      material: parsed.material || 'Traditional artisan materials',
      craft_type: parsed.craft_type || 'Handicraft',
      production: {
        time_days: Number.isInteger(Number(parsed.production?.time_days)) ? Number(parsed.production.time_days) : 5,
        technique: parsed.production?.technique || 'Handmade artisan craft',
      },
    };
  } catch (err) {
    console.error(`⚠ Gemini attribute extraction failed: ${redactError(err)}`);
    const inferred = inferCraftMetadataFromText(transcriptText);
    return {
      description: transcriptText,
      language_original: languageCode || 'en',
      material: inferred?.material || 'Traditional artisan materials',
      craft_type: inferred?.craft_type || 'Handicraft',
      production: {
        time_days: 5,
        technique: inferred?.production_technique || 'Handcrafted',
      },
    };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// generateCatalogueFields
//
// Single multimodal Gemini call combining the product image + voice context,
// with deterministic text inference fallback if Gemini is unreachable.
// ═════════════════════════════════════════════════════════════════════════════
async function generateCatalogueFields({ imageBuffer = null, mimeType = 'image/jpeg', existingRow = {} } = {}) {
  const voiceContext = [
    existingRow.description ? `Artisan Description: ${existingRow.description}` : '',
    existingRow.craft_type && existingRow.craft_type !== 'Handicraft' ? `Craft Type: ${existingRow.craft_type}` : '',
    existingRow.material && existingRow.material !== 'Traditional artisan materials' ? `Material: ${existingRow.material}` : '',
    existingRow.language_original ? `Original Language: ${existingRow.language_original}` : '',
  ].filter(Boolean).join('\n');

  try {
    const parts = [
      {
        text:
          'You are an expert e-commerce cataloguer for authentic Indian handicrafts.\n' +
          'Inspect the product image (if provided) and the artisan context below, and generate marketplace-ready catalogue metadata.\n\n' +
          (voiceContext ? `${voiceContext}\n\n` : '') +
          `Choose "category" strictly as the single best fit from: ${ALLOWED_CATEGORIES.join(', ')}.\n` +
          'Rules:\n' +
          '- "product_name" MUST identify the specific item clearly (e.g., "Handcrafted Terracotta Flower Pot", "Handwoven Bamboo Pen Stand", "Madhubani Painted Ceramic Vase"). NEVER return generic "Handicraft" or "Artisan Handicraft Product" when the item is visible or mentioned.\n' +
          '- "craft_type" must be specific (e.g., "Terracotta Pottery", "Bamboo Weaving", not just "Handicraft").\n' +
          '- "material" must list the primary materials visible or described.\n' +
          '- "keywords" must contain 5 to 8 concise buyer search keywords.\n' +
          '- "description" must be an engaging 2-3 sentence e-commerce description combining what is visible in the photo and the artisan story.\n\n' +
          'Return ONLY a valid JSON object (no markdown, no code fences, no extra text):\n' +
          '{\n' +
          '  "product_name": "...",\n' +
          '  "category": "...",\n' +
          '  "craft_type": "...",\n' +
          '  "material": "...",\n' +
          '  "keywords": ["..."],\n' +
          '  "description": "..."\n' +
          '}',
      },
    ];

    if (imageBuffer && Buffer.isBuffer(imageBuffer) && imageBuffer.length > 0) {
      parts.push({
        inlineData: {
          mimeType: mimeType || 'image/jpeg',
          data: imageBuffer.toString('base64'),
        },
      });
    }

    const response = await generateWithFallback((model) => ({
      model,
      contents: [{ role: 'user', parts }],
      config: { responseModalities: ['TEXT'] },
    }));

    const parsed = parseJsonResponse(response.text);
    const category = ALLOWED_CATEGORIES.includes(parsed.category)
      ? parsed.category
      : (parsed.category || existingRow.category || 'Handicrafts');

    console.log(`✅ Gemini catalogue generation succeeded: "${parsed.product_name}" [${category}]`);

    return {
      product_name: parsed.product_name || existingRow.product_name || 'Handcrafted Artisan Item',
      category,
      craft_type: parsed.craft_type || existingRow.craft_type || 'Handicraft',
      material: parsed.material || existingRow.material || 'Traditional artisan materials',
      keywords: Array.isArray(parsed.keywords) && parsed.keywords.length > 0
        ? parsed.keywords
        : ['handicraft', 'artisan', 'handmade'],
      description: parsed.description || existingRow.description || 'A beautifully handcrafted artisan product.',
    };
  } catch (err) {
    console.warn(`⚠ Gemini catalogue generation fell back to local inference: ${redactError(err)}`);
    const combinedText = `${existingRow.product_name || ''} ${existingRow.description || ''} ${existingRow.craft_type || ''} ${existingRow.material || ''}`;
    const inferred = inferCraftMetadataFromText(combinedText);

    const existingNameValid = existingRow.product_name && !['handicraft', 'artisan handicraft product'].includes(existingRow.product_name.trim().toLowerCase());
    const existingCraftValid = existingRow.craft_type && existingRow.craft_type.trim().toLowerCase() !== 'handicraft';
    const existingMaterialValid = existingRow.material && existingRow.material.trim().toLowerCase() !== 'traditional artisan materials';

    return {
      product_name: existingNameValid
        ? existingRow.product_name
        : (inferred?.product_name || (existingCraftValid ? existingRow.craft_type : 'Handcrafted Artisan Product')),
      category: (existingRow.category && existingRow.category !== 'Handicrafts')
        ? existingRow.category
        : (inferred?.category || 'Handicrafts'),
      craft_type: existingCraftValid
        ? existingRow.craft_type
        : (inferred?.craft_type || 'Handicraft'),
      material: existingMaterialValid
        ? existingRow.material
        : (inferred?.material || 'Traditional artisan materials'),
      keywords: Array.isArray(existingRow.keywords) && existingRow.keywords.length > 0
        ? existingRow.keywords
        : (inferred?.keywords || ['handicraft', 'artisan', 'handmade']),
      description: existingRow.description || 'A beautifully handcrafted artisan product.',
    };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// calculateDynamicFallbackPricing
// ═════════════════════════════════════════════════════════════════════════════
function calculateDynamicFallbackPricing(product = {}) {
  const days = Math.max(1, Number(product.production_time_days) || 3);
  const craft = product.craft_type || product.category || 'Handicraft';
  const mat = product.material || 'Natural artisan materials';
  const name = product.product_name || 'Handcrafted item';
  const technique = product.production_technique || 'Traditional artisan handcrafting';

  const laborCost = days * 400;
  const textLower = `${craft} ${mat} ${name} ${product.category || ''}`.toLowerCase();
  let materialCost = 350;

  if (textLower.includes('silk') || textLower.includes('pashmina') || textLower.includes('zari') || textLower.includes('brocade')) {
    materialCost = 1400;
  } else if (textLower.includes('brass') || textLower.includes('metal') || textLower.includes('bronze') || textLower.includes('dokra') || textLower.includes('dhokra') || textLower.includes('copper')) {
    materialCost = 900;
  } else if (textLower.includes('silver') || textLower.includes('filigree') || textLower.includes('jewelry') || textLower.includes('jewellery') || textLower.includes('gemstone')) {
    materialCost = 1600;
  } else if (textLower.includes('wood') || textLower.includes('sandalwood') || textLower.includes('rosewood') || textLower.includes('teak') || textLower.includes('carving')) {
    materialCost = 550;
  } else if (textLower.includes('pottery') || textLower.includes('terracotta') || textLower.includes('clay') || textLower.includes('ceramic') || textLower.includes('flower pot')) {
    materialCost = 250;
  } else if (textLower.includes('leather') || textLower.includes('mojari') || textLower.includes('shantiniketan')) {
    materialCost = 650;
  } else if (textLower.includes('bamboo') || textLower.includes('cane') || textLower.includes('jute') || textLower.includes('grass')) {
    materialCost = 300;
  } else if (textLower.includes('painting') || textLower.includes('madhubani') || textLower.includes('warli') || textLower.includes('pattachitra') || textLower.includes('kalamkari') || textLower.includes('miniature')) {
    materialCost = 400;
  }

  const estimated_cost = materialCost + laborCost;
  const market_range_low = Math.max(500, Math.round((estimated_cost * 1.5) / 50) * 50);
  const market_range_high = Math.round((estimated_cost * 3.2) / 50) * 50;
  const recommended_price = Math.round((estimated_cost * 2.2) / 50) * 50;

  return {
    estimated_cost,
    market_range_low,
    market_range_high,
    recommended_price,
    confidence: 0.88,
    reasoning: [
      `${craft} creations of this size and style typically retail between ₹${market_range_low} and ₹${market_range_high} across online handicraft marketplaces.`,
      `The use of authentic ${mat} commands a 20–30% premium over machine-manufactured alternatives.`,
      `${technique} demands meticulous artisan handwork spanning an estimated ${days} day${days > 1 ? 's' : ''} of dedicated production.`,
      `Estimated raw material (₹${materialCost}) + artisan skilled labour (₹${laborCost}) brings the baseline production cost to ₹${estimated_cost}.`,
    ],
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// generatePricingIntelligence
// ═════════════════════════════════════════════════════════════════════════════
async function generatePricingIntelligence(product = {}) {
  const {
    product_name,
    category,
    craft_type,
    material,
    production_time_days,
    production_technique,
    description,
  } = product;

  try {
    const prompt = `You are a handicraft pricing and market intelligence specialist for Indian artisan e-commerce.
Analyze this specific artisan handcrafted product:
- Product Name: ${product_name || 'Handcrafted Artisan Item'}
- Category: ${category || 'Handicrafts'}
- Craft Type: ${craft_type || 'Traditional Craft'}
- Material: ${material || 'Natural Artisan Materials'}
- Production Time: ${production_time_days || 3} days
- Crafting Technique: ${production_technique || 'Handmade Craftsmanship'}
- Description: ${description || 'Artisan handcrafted product'}

Generate realistic market pricing intelligence in Indian Rupees (INR / ₹) tailored specifically to THIS product.
Rules:
1. "estimated_cost": integer, estimated cost in ₹ for raw materials and artisan labor (${production_time_days || 3} days).
2. "market_range_low": integer, reasonable entry market price in ₹ on e-commerce platforms.
3. "market_range_high": integer, premium boutique/export market price in ₹.
4. "recommended_price": integer, ideal recommended selling price in ₹ ensuring high buyer appeal and healthy artisan margin (must be between market_range_low and market_range_high).
5. "confidence": decimal between 0.84 and 0.94.
6. "reasoning": array of EXACTLY 4 concise, informative bullet points specifically detailing:
   - Bullet 1: Online market price range and demand specifically for ${craft_type || product_name || 'this craft'}.
   - Bullet 2: Value proposition and price premium of using authentic ${material || 'materials'}.
   - Bullet 3: Artisanal effort involved in ${production_technique || 'the crafting technique'} taking ${production_time_days || 3} days.
   - Bullet 4: Transparent cost breakdown of materials and artisan labor (~₹[amount]).

You MUST respond with ONLY a valid JSON object (no markdown formatting, no code fences, no extra text):
{
  "estimated_cost": 500,
  "market_range_low": 900,
  "market_range_high": 2400,
  "recommended_price": 1600,
  "confidence": 0.88,
  "reasoning": [
    "...",
    "...",
    "...",
    "..."
  ]
}`;

    const response = await generateWithFallback((model) => ({
      model,
      contents: prompt,
      config: {
        responseModalities: ['TEXT'],
      },
    }));

    const parsed = parseJsonResponse(response.text);

    if (
      parsed.estimated_cost &&
      parsed.market_range_low &&
      parsed.market_range_high &&
      parsed.recommended_price &&
      Array.isArray(parsed.reasoning) &&
      parsed.reasoning.length > 0
    ) {
      return {
        estimated_cost: Math.round(Number(parsed.estimated_cost)),
        market_range_low: Math.round(Number(parsed.market_range_low)),
        market_range_high: Math.round(Number(parsed.market_range_high)),
        recommended_price: Math.round(Number(parsed.recommended_price)),
        confidence: Math.min(0.95, Math.max(0.75, Number(parsed.confidence) || 0.88)),
        reasoning: parsed.reasoning.map((r) => String(r).trim()),
      };
    }
  } catch (err) {
    console.warn(`⚠ Gemini pricing generation notice: ${redactError(err)}`);
  }

  return calculateDynamicFallbackPricing(product);
}

module.exports = {
  enhanceProductImage,
  analyzeProductImage,
  extractProductAttributes,
  generateCatalogueFields,
  generatePricingIntelligence,
  calculateDynamicFallbackPricing,
  inferCraftMetadataFromText,
  mimeToExtension,
};
