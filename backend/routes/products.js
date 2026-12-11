const express = require('express');
const { v4: uuidv4 } = require('uuid');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const pool = require('../db/pool');
const authMiddleware = require('../middleware/auth');
const requireRole = authMiddleware.requireRole;
const errorResponse = require('../utils/errorResponse');
const formatProduct = require('../utils/formatProduct');
const {
  saveMediaBuffer,
  deleteMediaByUrl,
  loadImageBufferFromUrl,
} = require('../utils/mediaStore');
const {
  enhanceProductImage,
  analyzeProductImage,
  extractProductAttributes,
  generatePricingIntelligence,
} = require('../utils/geminiService');
const { transcribeAudio } = require('../utils/assemblyService');
const { transcribeWithBhashini } = require('../utils/bhashiniService');


const router = express.Router();

// ─── Multer setup (in-memory storage; media goes to Neon PostgreSQL, temp audio is deleted) ──
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB for raw high-res camera captures
});

function resolveAudioExt(file) {
  const ext = path.extname(file?.originalname || '');
  if (ext && ext !== '.') return ext;
  const mimeExtMap = {
    'audio/webm': '.webm',
    'audio/wav': '.wav',
    'audio/mp3': '.mp3',
    'audio/mpeg': '.mp3',
    'audio/ogg': '.ogg',
    'audio/mp4': '.m4a',
    'audio/x-m4a': '.m4a',
  };
  return mimeExtMap[file?.mimetype] || '.webm';
}

// ─── Helper: fetch product row by ID ────────────────────────────────────────
async function getProductById(productId) {
  const result = await pool.query(
    `SELECT p.*, 
            COALESCE(a.display_name, a.username, 'Master Artisan') AS artisan_name, 
            a.username AS artisan_username,
            a.mobile_number AS artisan_phone,
            a.region AS artisan_region
     FROM products p
     LEFT JOIN artisans a ON p.artisan_id = a.id
     WHERE p.product_id = $1`,
    [productId]
  );
  return result.rows[0] || null;
}

// ═════════════════════════════════════════════════════════════════════════════
// 9. GET /products — Buyer-facing product list (PUBLIC, no auth)
//    Must be defined BEFORE the /:id routes so Express doesn't treat
//    "products" path segments as :id.
// ═════════════════════════════════════════════════════════════════════════════
router.get('/', async (req, res) => {
  try {
    const { category, craft_type, min_price, max_price, search } = req.query;

    let query = `
      SELECT p.*, 
             COALESCE(a.display_name, a.username, 'Master Artisan') AS artisan_name, 
             a.username AS artisan_username,
             a.mobile_number AS artisan_phone,
             a.region AS artisan_region
      FROM products p
      LEFT JOIN artisans a ON p.artisan_id = a.id
      WHERE p.status = $1
    `;
    const params = ['published'];
    let paramIndex = 2;

    if (category) {
      query += ` AND p.category = $${paramIndex++}`;
      params.push(category);
    }
    if (craft_type) {
      query += ` AND p.craft_type = $${paramIndex++}`;
      params.push(craft_type);
    }
    if (min_price) {
      query += ` AND p.pricing_recommended_price >= $${paramIndex++}`;
      params.push(Number(min_price));
    }
    if (max_price) {
      query += ` AND p.pricing_recommended_price <= $${paramIndex++}`;
      params.push(Number(max_price));
    }

    // Parameterized search query across title, description, category, craft_type, material, artisan name, artisan region
    if (search && typeof search === 'string' && search.trim()) {
      const searchTerm = `%${search.trim()}%`;
      const sParam = `$${paramIndex++}`;
      query += ` AND (
        p.product_name ILIKE ${sParam}
        OR LOWER(p.product_name) LIKE LOWER(${sParam})
        OR p.description ILIKE ${sParam}
        OR LOWER(p.description) LIKE LOWER(${sParam})
        OR p.category ILIKE ${sParam}
        OR p.craft_type ILIKE ${sParam}
        OR p.material ILIKE ${sParam}
        OR COALESCE(a.display_name, a.username, '') ILIKE ${sParam}
        OR LOWER(COALESCE(a.display_name, a.username, '')) LIKE LOWER(${sParam})
        OR COALESCE(a.region, '') ILIKE ${sParam}
        OR LOWER(COALESCE(a.region, '')) LIKE LOWER(${sParam})
      )`;
      params.push(searchTerm);
    }

    query += ' ORDER BY p.created_at DESC';

    const result = await pool.query(query, params);

    res.status(200).json({
      products: result.rows.map(formatProduct),
    });
  } catch (err) {
    console.error('List products error:', err);
    return errorResponse(res, 500, 'Failed to fetch products');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 1. POST /products — Create Draft Product (artisan only)
// ═════════════════════════════════════════════════════════════════════════════
router.post('/', authMiddleware, requireRole('artisan'), async (req, res) => {
  try {
    const artisan_id = req.artisan_id;
    const { images, language_original } = req.body;

    const product_id = uuidv4();
    const imagesOriginalUrl = images?.original_url || null;

    await pool.query(
      `INSERT INTO products (product_id, artisan_id, images_original_url, language_original, status)
       VALUES ($1, $2, $3, $4, 'draft')`,
      [product_id, artisan_id, imagesOriginalUrl, language_original || null]
    );

    const row = await getProductById(product_id);

    res.status(201).json(formatProduct(row));
  } catch (err) {
    console.error('Create product error:', err);
    return errorResponse(res, 500, 'Failed to create product');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. GET /products/:id — Get Product by ID (auth required)
// ═════════════════════════════════════════════════════════════════════════════
router.get('/:id', authMiddleware, async (req, res) => {
  try {
    const row = await getProductById(req.params.id);

    if (!row) {
      return errorResponse(res, 404, 'Product not found');
    }

    res.status(200).json(formatProduct(row));
  } catch (err) {
    console.error('Get product error:', err);
    return errorResponse(res, 500, 'Failed to fetch product');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. POST /products/:id/image — Upload & Enhance Image (artisan only, ownership checked)
// ═════════════════════════════════════════════════════════════════════════════
router.post('/:id/image', authMiddleware, requireRole('artisan'), upload.single('image'), async (req, res) => {
  try {
    const row = await getProductById(req.params.id);
    if (!row) {
      return errorResponse(res, 404, 'Product not found');
    }

    // Ownership verification
    if (row.artisan_id !== req.artisan_id) {
      return errorResponse(res, 403, 'You do not have permission to modify this product');
    }

    if (!req.file || !req.file.buffer) {
      return errorResponse(res, 400, 'Image file is required (field name: "image")');
    }

    const imageBuffer = req.file.buffer;
    const imageMime = req.file.mimetype || 'image/jpeg';

    // Store image directly in Neon PostgreSQL (media_assets)
    const saved = await saveMediaBuffer(imageBuffer, imageMime);
    const originalUrl = saved.url;
    const enhancedUrl = originalUrl; // fallback: use original if enhancement fails

    await pool.query(
      'UPDATE products SET images_original_url = $1, images_enhanced_url = $2 WHERE product_id = $3',
      [originalUrl, enhancedUrl, req.params.id]
    );

    // Clean up any previous media rows replaced by this upload
    if (row.images_original_url && row.images_original_url !== originalUrl) {
      await deleteMediaByUrl(row.images_original_url).catch(() => {});
    }
    if (row.images_enhanced_url && row.images_enhanced_url !== row.images_original_url && row.images_enhanced_url !== enhancedUrl) {
      await deleteMediaByUrl(row.images_enhanced_url).catch(() => {});
    }

    // Respond immediately so mobile and desktop uploads complete instantly
    res.status(200).json({
      images: {
        original_url: originalUrl,
        enhanced_url: enhancedUrl,
      },
    });

    // ─── Async background enhancement (non-blocking) ────────────────────
    setImmediate(async () => {
      try {
        const result = await enhanceProductImage(imageBuffer, imageMime);

        if (result && result.buffer && result.buffer.length > 0) {
          const savedEnhanced = await saveMediaBuffer(result.buffer, result.mimeType || 'image/png');
          await pool.query(
            'UPDATE products SET images_enhanced_url = $1 WHERE product_id = $2',
            [savedEnhanced.url, req.params.id]
          );
          console.log(`✅ Background enhanced image saved to Neon DB: ${savedEnhanced.url}`);
        }
      } catch (enhanceErr) {
        console.warn(
          '⚠ Background image enhancement skipped/failed:',
          enhanceErr.message || enhanceErr
        );
      }
    });
  } catch (err) {
    console.error('Image upload error:', err);
    return errorResponse(res, 500, 'Failed to process image');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 3b. POST /products/:id/enhanced-image — Upload AI-enhanced / background-removed image
// ═════════════════════════════════════════════════════════════════════════════
router.post('/:id/enhanced-image', authMiddleware, requireRole('artisan'), upload.single('image'), async (req, res) => {
  try {
    const row = await getProductById(req.params.id);
    if (!row) {
      return errorResponse(res, 404, 'Product not found');
    }
    if (row.artisan_id !== req.artisan_id) {
      return errorResponse(res, 403, 'You do not have permission to modify this product');
    }
    if (!req.file || !req.file.buffer) {
      return errorResponse(res, 400, 'Image file is required');
    }

    const saved = await saveMediaBuffer(req.file.buffer, req.file.mimetype || 'image/png');
    const enhancedUrl = saved.url;
    await pool.query(
      'UPDATE products SET images_enhanced_url = $1 WHERE product_id = $2',
      [enhancedUrl, req.params.id]
    );

    if (row.images_enhanced_url && row.images_enhanced_url !== row.images_original_url) {
      await deleteMediaByUrl(row.images_enhanced_url).catch(() => {});
    }

    res.status(200).json({
      images: {
        original_url: row.images_original_url,
        enhanced_url: enhancedUrl,
      },
    });
  } catch (err) {
    console.error('Enhanced image upload error:', err);
    return errorResponse(res, 500, 'Failed to save enhanced image');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 3c. POST /products/:id/remove-background — AI background removal (RMBG-1.4)
// Accepts optional multipart image file directly from client or uses existing product photo
// ═════════════════════════════════════════════════════════════════════════════
router.post('/:id/remove-background', authMiddleware, requireRole('artisan'), upload.single('image'), async (req, res) => {
  try {
    const row = await getProductById(req.params.id);
    if (!row) {
      return errorResponse(res, 404, 'Product not found');
    }
    if (row.artisan_id !== req.artisan_id) {
      return errorResponse(res, 403, 'You do not have permission to modify this product');
    }

    const mode = req.body?.mode || req.query?.mode || 'studio';
    let sourceBuffer = null;
    let sourceMime = 'image/jpeg';
    let originalUrl = row.images_original_url;

    // 1. If client provided the image file directly, use it
    if (req.file && req.file.buffer && req.file.buffer.length > 0) {
      sourceBuffer = req.file.buffer;
      sourceMime = req.file.mimetype || 'image/jpeg';
      const savedOriginal = await saveMediaBuffer(sourceBuffer, sourceMime);
      originalUrl = savedOriginal.url;
      await pool.query(
        'UPDATE products SET images_original_url = $1 WHERE product_id = $2',
        [originalUrl, req.params.id]
      );
      if (row.images_original_url && row.images_original_url !== row.images_enhanced_url) {
        await deleteMediaByUrl(row.images_original_url).catch(() => {});
      }
    } else {
      // 2. Otherwise load existing image from Neon DB / URL
      const sourceUrl = row.images_original_url || row.images_enhanced_url;
      if (!sourceUrl) {
        return errorResponse(res, 400, 'Product has no original image to process. Please upload a photo first.');
      }

      const loaded = await loadImageBufferFromUrl(sourceUrl);
      if (!loaded) {
        return errorResponse(res, 404, 'Original photo file not found on server. Please retake or re-upload your craft photo.');
      }
      sourceBuffer = loaded.buffer;
      sourceMime = loaded.mimeType;
    }

    const { removeBackgroundFromBuffer } = require('../utils/backgroundRemovalService');
    const { buffer: enhancedBuffer, mimeType: enhancedMime } = await removeBackgroundFromBuffer(sourceBuffer, sourceMime, mode);
    const savedEnhanced = await saveMediaBuffer(enhancedBuffer, enhancedMime);

    await pool.query(
      'UPDATE products SET images_enhanced_url = $1 WHERE product_id = $2',
      [savedEnhanced.url, req.params.id]
    );

    if (row.images_enhanced_url && row.images_enhanced_url !== originalUrl) {
      await deleteMediaByUrl(row.images_enhanced_url).catch(() => {});
    }

    res.status(200).json({
      images: {
        original_url: originalUrl,
        enhanced_url: savedEnhanced.url,
      },
    });
  } catch (err) {
    console.error('Remove background error:', err);
    return errorResponse(res, 500, err.message || 'Failed to remove background');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. POST /products/:id/voice — Upload & Transcribe Voice (artisan only, ownership checked)
// ═════════════════════════════════════════════════════════════════════════════
router.post('/:id/voice', authMiddleware, requireRole('artisan'), upload.single('audio'), async (req, res) => {
  try {
    const row = await getProductById(req.params.id);
    if (!row) {
      return errorResponse(res, 404, 'Product not found');
    }

    // Ownership verification
    if (row.artisan_id !== req.artisan_id) {
      return errorResponse(res, 403, 'You do not have permission to modify this product');
    }

    if (!req.file || !req.file.buffer) {
      return errorResponse(res, 400, 'Audio file is required (field name: "audio")');
    }

    const preferredLanguage = req.body.language || null;
    const tempAudioPath = path.join(os.tmpdir(), `voice_${uuidv4()}${resolveAudioExt(req.file)}`);
    fs.writeFileSync(tempAudioPath, req.file.buffer);

    let transcriptText = '';
    let languageCode = preferredLanguage || 'ta';
    let confidence = 0.95;

    try {
      // 1. Attempt Bhashini (MeitY Govt AI) if credentials are provided in .env
      if (process.env.BHASHINI_USER_ID && process.env.BHASHINI_API_KEY) {
        try {
          console.log(`🇮🇳 [Voice Pipeline] Calling Bhashini ULCA Speech Recognition (${preferredLanguage || 'auto'})...`);
          const bhashiniRes = await transcribeWithBhashini(tempAudioPath, preferredLanguage);
          transcriptText = bhashiniRes.text;
          languageCode = bhashiniRes.languageCode;
          confidence = bhashiniRes.confidence;
          console.log(`✅ [Voice Pipeline] Bhashini successfully transcribed audio!`);
        } catch (bhashiniErr) {
          console.warn(`⚠️ [Voice Pipeline] Bhashini transcription failed (${bhashiniErr.message}). Seamlessly falling back to AssemblyAI...`);
        }
      }

      // 2. Fallback to AssemblyAI if Bhashini was not configured or threw an error
      if (!transcriptText) {
        console.log(`🎙️ [AssemblyAI] Transcribing voice input: ${req.file.originalname} [Language: ${preferredLanguage || 'auto-detect'}]`);
        const assemblyRes = await transcribeAudio(tempAudioPath, preferredLanguage);
        transcriptText = assemblyRes.text;
        languageCode = assemblyRes.languageCode;
        confidence = assemblyRes.confidence;
      }
    } finally {
      // Always delete temporary audio immediately after transcription
      if (fs.existsSync(tempAudioPath)) {
        try { fs.unlinkSync(tempAudioPath); } catch {}
      }
    }

    console.log(`🤖 [Gemini] Interpreting transcript and extracting attributes (language: ${languageCode})...`);
    const extracted = await extractProductAttributes(transcriptText, languageCode);

    const voiceResult = {
      description: extracted.description,
      language_original: extracted.language_original || row.language_original || languageCode || 'en',
      material: extracted.material,
      craft_type: extracted.craft_type,
      production: {
        time_days: extracted.production?.time_days || 5,
        technique: extracted.production?.technique || 'Handcrafted',
      },
      transcription_confidence: confidence,
    };

    // Update the product with extracted attributes in PostgreSQL
    await pool.query(
      `UPDATE products
       SET description = $1, language_original = $2, material = $3,
           craft_type = $4, production_time_days = $5, production_technique = $6
       WHERE product_id = $7`,
      [
        voiceResult.description,
        voiceResult.language_original,
        voiceResult.material,
        voiceResult.craft_type,
        voiceResult.production.time_days,
        voiceResult.production.technique,
        req.params.id,
      ]
    );

    console.log(`✅ [Voice Pipeline] Successfully processed voice and updated product ${req.params.id}`);
    res.status(200).json(voiceResult);
  } catch (err) {
    const safeMessage = (err.message || String(err))
      .replace(process.env.ASSEMBLYAI_API_KEY || '', '[REDACTED]')
      .replace(process.env.GEMINI_API_KEY || '', '[REDACTED]');
    console.error('Voice pipeline error:', safeMessage);
    return errorResponse(res, 500, `Failed to process voice: ${safeMessage}`);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. POST /products/:id/catalogue — Generate Catalogue Fields (artisan only, ownership checked)
// ═════════════════════════════════════════════════════════════════════════════
router.post('/:id/catalogue', authMiddleware, requireRole('artisan'), async (req, res) => {
  try {
    const row = await getProductById(req.params.id);
    if (!row) {
      return errorResponse(res, 404, 'Product not found');
    }

    // Ownership verification
    if (row.artisan_id !== req.artisan_id) {
      return errorResponse(res, 403, 'You do not have permission to modify this product');
    }

    let catalogueFields = null;

    // ─── Attempt Gemini-powered catalogue generation from image ──────
    const imageUrl = row.images_enhanced_url || row.images_original_url;
    if (imageUrl) {
      try {
        const loadedImage = await loadImageBufferFromUrl(imageUrl);
        if (loadedImage) {
          const analysis = await analyzeProductImage(loadedImage.buffer, loadedImage.mimeType);

          if (analysis) {
            const { GoogleGenAI } = require('@google/genai');
            const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

            const structuredResponse = await ai.models.generateContent({
              model: 'gemini-3.6-flash',
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text:
                        'Based on the following analysis of an artisan handicraft product, generate catalogue fields in STRICT JSON format (no markdown, no code fences, no extra text).\n\n' +
                        'Analysis:\n' + analysis + '\n\n' +
                        'Return ONLY a JSON object with exactly these fields:\n' +
                        '{\n' +
                        '  "product_name": "A concise, marketable product title",\n' +
                        '  "category": "A single product category",\n' +
                        '  "keywords": ["array", "of", "search", "keywords"],\n' +
                        '  "description": "A compelling product description for e-commerce"\n' +
                        '}',
                    },
                  ],
                },
              ],
              config: {
                responseModalities: ['TEXT'],
              },
            });

            const responseText = (structuredResponse.text || '').trim();
            const jsonStr = responseText.replace(/^```(?:json)?\n?/i, '').replace(/\n?```$/i, '').trim();

            try {
              catalogueFields = JSON.parse(jsonStr);
              console.log('✅ Gemini catalogue generation succeeded');
            } catch (parseErr) {
              console.warn('⚠ Gemini returned non-JSON catalogue response:', responseText.substring(0, 200));
            }
          }
        }
      } catch (geminiErr) {
        console.warn('⚠ Gemini catalogue generation failed:', geminiErr.message || geminiErr);
      }
    }

    // ─── Fallback: use existing product data or sensible defaults ────
    if (!catalogueFields) {
      console.warn('⚠ Using fallback catalogue data (Gemini unavailable or no image)');
      catalogueFields = {
        product_name: row.product_name || row.craft_type || 'Artisan Handicraft Product',
        category: row.category || 'Handicrafts',
        keywords: row.keywords || ['handicraft', 'artisan', 'handmade'],
        description: row.description || 'A beautifully handcrafted artisan product.',
      };
    }

    const result = {
      product_name: catalogueFields.product_name || 'Artisan Handicraft Product',
      category: catalogueFields.category || 'Handicrafts',
      keywords: Array.isArray(catalogueFields.keywords) ? catalogueFields.keywords : ['handicraft', 'artisan', 'handmade'],
      description: catalogueFields.description || 'A beautifully handcrafted artisan product.',
    };

    await pool.query(
      `UPDATE products
       SET product_name = $1, category = $2, keywords = $3, description = $4
       WHERE product_id = $5`,
      [
        result.product_name,
        result.category,
        result.keywords,
        result.description,
        req.params.id,
      ]
    );

    res.status(200).json(result);
  } catch (err) {
    console.error('Catalogue generation error:', err);
    return errorResponse(res, 500, 'Failed to generate catalogue fields');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. GET /products/:id/price — Get Price Recommendation (artisan only, ownership checked)
// ═════════════════════════════════════════════════════════════════════════════
router.get('/:id/price', authMiddleware, requireRole('artisan'), async (req, res) => {
  try {
    const row = await getProductById(req.params.id);
    if (!row) {
      return errorResponse(res, 404, 'Product not found');
    }

    // Ownership verification
    if (row.artisan_id !== req.artisan_id) {
      return errorResponse(res, 403, 'You do not have permission to modify this product');
    }

    console.log(`🤖 [Pricing] Generating dynamic AI pricing for: ${row.product_name || row.craft_type || req.params.id}...`);
    const pricingData = await generatePricingIntelligence(row);

    await pool.query(
      `UPDATE products
       SET pricing_estimated_cost = $1, pricing_market_range_low = $2,
           pricing_market_range_high = $3, pricing_recommended_price = $4,
           pricing_confidence = $5, pricing_reasoning = $6
       WHERE product_id = $7`,
      [
        pricingData.estimated_cost,
        pricingData.market_range_low,
        pricingData.market_range_high,
        pricingData.recommended_price,
        pricingData.confidence,
        pricingData.reasoning,
        req.params.id,
      ]
    );

    console.log(`✅ [Pricing] Generated: Est ₹${pricingData.estimated_cost} | Range ₹${pricingData.market_range_low}-₹${pricingData.market_range_high} | Rec ₹${pricingData.recommended_price}`);
    res.status(200).json({ pricing: pricingData });
  } catch (err) {
    console.error('Price recommendation error:', err);
    return errorResponse(res, 500, 'Failed to generate price recommendation');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 7. PUT /products/:id/confirm — Confirm Product (artisan only, ownership checked)
// ═════════════════════════════════════════════════════════════════════════════
router.put('/:id/confirm', authMiddleware, requireRole('artisan'), async (req, res) => {
  try {
    const row = await getProductById(req.params.id);
    if (!row) {
      return errorResponse(res, 404, 'Product not found');
    }

    // Ownership verification
    if (row.artisan_id !== req.artisan_id) {
      return errorResponse(res, 403, 'You do not have permission to modify this product');
    }

    const allowedFields = {
      product_name: 'product_name',
      category: 'category',
      craft_type: 'craft_type',
      material: 'material',
      description: 'description',
      language_original: 'language_original',
      keywords: 'keywords',
    };

    const setClauses = ['status = \'confirmed\''];
    const values = [];
    let paramIndex = 1;

    for (const [jsonKey, dbColumn] of Object.entries(allowedFields)) {
      if (req.body[jsonKey] !== undefined) {
        setClauses.push(`${dbColumn} = $${paramIndex++}`);
        values.push(req.body[jsonKey]);
      }
    }

    if (req.body.pricing) {
      const pricingMap = {
        estimated_cost: 'pricing_estimated_cost',
        market_range_low: 'pricing_market_range_low',
        market_range_high: 'pricing_market_range_high',
        recommended_price: 'pricing_recommended_price',
        confidence: 'pricing_confidence',
        reasoning: 'pricing_reasoning',
      };
      for (const [key, col] of Object.entries(pricingMap)) {
        if (req.body.pricing[key] !== undefined) {
          setClauses.push(`${col} = $${paramIndex++}`);
          values.push(req.body.pricing[key]);
        }
      }
    }

    if (req.body.production) {
      if (req.body.production.time_days !== undefined) {
        setClauses.push(`production_time_days = $${paramIndex++}`);
        values.push(req.body.production.time_days);
      }
      if (req.body.production.technique !== undefined) {
        setClauses.push(`production_technique = $${paramIndex++}`);
        values.push(req.body.production.technique);
      }
    }

    if (req.body.images) {
      if (req.body.images.original_url !== undefined) {
        setClauses.push(`images_original_url = $${paramIndex++}`);
        values.push(req.body.images.original_url);
      }
      if (req.body.images.enhanced_url !== undefined) {
        setClauses.push(`images_enhanced_url = $${paramIndex++}`);
        values.push(req.body.images.enhanced_url);
      }
    }

    values.push(req.params.id);

    await pool.query(
      `UPDATE products SET ${setClauses.join(', ')} WHERE product_id = $${paramIndex}`,
      values
    );

    const updated = await getProductById(req.params.id);
    res.status(200).json(formatProduct(updated));
  } catch (err) {
    console.error('Confirm product error:', err);
    return errorResponse(res, 500, 'Failed to confirm product');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 8. PUT /products/:id/publish — Publish Product (artisan only, ownership checked)
// ═════════════════════════════════════════════════════════════════════════════
router.put('/:id/publish', authMiddleware, requireRole('artisan'), async (req, res) => {
  try {
    const row = await getProductById(req.params.id);
    if (!row) {
      return errorResponse(res, 404, 'Product not found');
    }

    // Ownership verification
    if (row.artisan_id !== req.artisan_id) {
      return errorResponse(res, 403, 'You do not have permission to modify this product');
    }

    if (row.status !== 'confirmed') {
      return errorResponse(
        res,
        400,
        `Cannot publish product — current status is "${row.status}". Product must be confirmed before publishing.`
      );
    }

    // Remove redundant non-enhanced original image from Neon DB once published
    if (row.images_enhanced_url && row.images_original_url && row.images_original_url !== row.images_enhanced_url) {
      await deleteMediaByUrl(row.images_original_url).catch(() => {});
      await pool.query(
        "UPDATE products SET status = 'published', images_original_url = NULL WHERE product_id = $1",
        [req.params.id]
      );
    } else {
      await pool.query(
        "UPDATE products SET status = 'published' WHERE product_id = $1",
        [req.params.id]
      );
    }

    res.status(200).json({ status: 'published' });
  } catch (err) {
    console.error('Publish product error:', err);
    return errorResponse(res, 500, 'Failed to publish product');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 10. GET /products/:id/export — Export Product (artisan only, ownership checked)
// ═════════════════════════════════════════════════════════════════════════════
router.get('/:id/export', authMiddleware, requireRole('artisan'), async (req, res) => {
  try {
    const row = await getProductById(req.params.id);
    if (!row) {
      return errorResponse(res, 404, 'Product not found');
    }

    // Ownership verification
    if (row.artisan_id !== req.artisan_id) {
      return errorResponse(res, 403, 'You do not have permission to modify this product');
    }

    res.status(200).json(formatProduct(row));
  } catch (err) {
    console.error('Export product error:', err);
    return errorResponse(res, 500, 'Failed to export product');
  }
});

module.exports = router;
