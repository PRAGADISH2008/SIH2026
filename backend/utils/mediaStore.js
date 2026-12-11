const fs = require('fs');
const path = require('path');
const { v4: uuidv4, validate: isUuid } = require('uuid');
const pool = require('../db/pool');

const MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/**
 * Save a binary media buffer into PostgreSQL (media_assets) and return its public URL.
 */
async function saveMediaBuffer(buffer, mimeType = 'image/png') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Cannot save empty media buffer');
  }

  const id = uuidv4();
  const cleanMime = (mimeType && typeof mimeType === 'string') ? mimeType.split(';')[0].trim() : 'image/png';

  await pool.query(
    `INSERT INTO media_assets (id, mime_type, data, size_bytes)
     VALUES ($1, $2, $3, $4)`,
    [id, cleanMime, buffer, buffer.length]
  );

  return {
    id,
    url: `/media/${id}`,
  };
}

/**
 * Extract media UUID from a URL like /media/<uuid> or /api/v1/media/<uuid>.
 */
function extractMediaId(url) {
  if (!url || typeof url !== 'string') return null;
  const clean = url.split('?')[0];
  const match = clean.match(/\/(?:api\/v1\/)?media\/([0-9a-f-]{36})$/i);
  if (!match) return null;
  return isUuid(match[1]) ? match[1] : null;
}

/**
 * Fetch a media asset row by UUID.
 */
async function getMediaById(id) {
  if (!id || !isUuid(id)) return null;
  const result = await pool.query(
    'SELECT id, mime_type, data, size_bytes, created_at FROM media_assets WHERE id = $1',
    [id]
  );
  return result.rows[0] || null;
}

/**
 * Delete a media asset from PostgreSQL if the given URL points to /media/:id.
 */
async function deleteMediaByUrl(url) {
  const id = extractMediaId(url);
  if (!id) return false;
  const result = await pool.query('DELETE FROM media_assets WHERE id = $1', [id]);
  return result.rowCount > 0;
}

/**
 * Load an image buffer from either Neon DB (/media/:id), local /uploads/, or an http(s) URL.
 */
async function loadImageBufferFromUrl(url) {
  if (!url || typeof url !== 'string') return null;

  const mediaId = extractMediaId(url);
  if (mediaId) {
    const asset = await getMediaById(mediaId);
    if (!asset) return null;
    return { buffer: asset.data, mimeType: asset.mime_type };
  }

  if (url.startsWith('/uploads/')) {
    const filePath = path.join(__dirname, '..', 'uploads', path.basename(url.split('?')[0]));
    if (fs.existsSync(filePath)) {
      const ext = path.extname(filePath).toLowerCase();
      return {
        buffer: fs.readFileSync(filePath),
        mimeType: MIME_MAP[ext] || 'image/jpeg',
      };
    }
  }

  if (/^https?:\/\//i.test(url)) {
    const res = await fetch(url);
    if (res.ok) {
      const arrayBuf = await res.arrayBuffer();
      const contentType = res.headers.get('content-type') || 'image/jpeg';
      return {
        buffer: Buffer.from(arrayBuf),
        mimeType: contentType.split(';')[0].trim(),
      };
    }
  }

  return null;
}

module.exports = {
  saveMediaBuffer,
  extractMediaId,
  getMediaById,
  deleteMediaByUrl,
  loadImageBufferFromUrl,
};
