// --- CONFIG & SECURITY CONSTANTS ---
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 Menit
const MAX_REQUESTS_PER_WINDOW = 6;       // Maksimal 6 request / IP / menit
const MAX_TEXT_LENGTH = 1500;            // Batas maksimal karakter input teks
const MAX_BASE64_SIZE_BYTES = 5 * 1024 * 1024; // Maksimal ukuran gambar ~5MB

const ipCache = new Map();

// Daftar White-list Model AI yang Diizinkan
const ALLOWED_MODELS = new Set([
  "mimo-v2.5-pro",
  "deepseek-v4.1-flash",
  "glm-5.3-flash",
  "kimi-k2.8",
  "glm-5.3-uncensored"
]);

// Helper 1: Sanitasi karakter kontrol tak terlihat
function sanitizeText(str) {
  if (typeof str !== "string") return "";
  return str
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
    .trim();
}

// Helper 2: Pre-filter kata kunci berbahaya (Blokir di server sebelum makan token API)
function containsBlockedKeywords(text) {
  if (!text) return false;
  const blockedPattern = /\b(ransomware|keylogger|trojan|ddos|carding|phishing|deface|sql\s*injection|exploit|bunuh\s*diri|merakit\s*bom|narkoba|sabu|bokep|porn|porno)\b/i;
  return blockedPattern.test(text);
}

// Helper 3: Ambil konteks web ringkas (Baca URL user via Jina / Google Snippet via Serper)
async function getSmartWebContext(userQuery) {
  if (!userQuery || typeof userQuery !== "string") return "";

  // A. Jika user menempelkan link (artikel / Google Docs publik / web)
  const urlMatch = userQuery.match(/https?:\/\/[^\s]+/i);
  if (urlMatch) {
    try {
      const targetUrl = urlMatch[0];
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);

      const res = await fetch(`https://r.jina.ai/${targetUrl}`, {
        headers: { "X-Return-Format": "text" },
        signal: controller.signal
      });
      clearTimeout(timeout);

      if (res.ok) {
        const rawText = await res.text();
        // Pangkas & rapikan spasi agar maksimal ~2200 karakter (~450 token)
        const cleanPage = rawText.replace(/\s+/g, " ").trim().slice(0, 2200);
        return `\n[Konteks dari Link User (${targetUrl})]:\n${cleanPage}\n`;
      }
    } catch (err) {
      console.warn("[Jina Reader Skip]:", err.message);
    }
  }

  // B. Jika pertanyaan butuh info real-time (Opsional jika SERPER_API_KEY diisi di Vercel)
  const serperKey = process.env.SERPER_API_KEY;
  const needsSearch = /\b(terbaru|hari ini|sekarang|berita|jadwal|harga|siapa|kapan|2025|2026|update|rilis)\b/i.test(userQuery);

  if (serperKey && needsSearch && userQuery.length <= 200) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);

      const searchRes = await fetch("https://google.serper.dev/search", {
        method: "POST",
        headers: {
          "X-API-KEY": serperKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ q: userQuery, gl: "id", hl: "id", num: 3 }),
        signal: controller.signal
      });
      clearTimeout(timeout);

      if (searchRes.ok) {
        const searchData = await searchRes.json();
        const snippets = (searchData.organic || [])
          .slice(0, 3)
          .map((item, idx) => `${idx + 1}. ${item.title}: ${item.snippet}`)
          .join("\n");

        if (snippets) {
          return `\n[Referensi Google Search Terkini]:\n${snippets}\n`;
        }
      }
    } catch (err) {
      console.warn("[Serper Search Skip]:", err.message);
    }
  }

  return "";
}

export default async function handler(req, res) {
  // 1. Keamanan Header
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-XSS-Protection", "1; mode=block");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Metode HTTP tidak diizinkan." });
  }

  // 2. Deteksi IP Client
  const rawIpHeader = req.headers["x-forwarded-for"];
  const clientIp = rawIpHeader
    ? rawIpHeader.split(",")[0].trim()
    : req.headers["x-real-ip"] || req.socket?.remoteAddress || "unknown_ip";

  // 3. In-Memory Rate Limiting (6 req / menit / IP)
  const now = Date.now();
  const userRate = ipCache.get(clientIp) || { count: 0, startTime: now };

  if (now - userRate.startTime > RATE_LIMIT_WINDOW_MS) {
    userRate.count = 1;
    userRate.startTime = now;
  } else {
    userRate.count += 1;
  }
  ipCache.set(clientIp, userRate);

  if (ipCache.size > 200) {
    for (const [ip, data] of ipCache.entries()) {
      if (now - data.startTime > RATE_LIMIT_WINDOW_MS) ipCache.delete(ip);
    }
  }

  if (userRate.count > MAX_REQUESTS_PER_WINDOW) {
    return res.status(429).json({
      error: "Terlalu banyak permintaan dari IP Anda. Harap tunggu 1 menit.",
    });
  }

  // 4. Validasi Body Payload
  const { conversation, conservation, model } = req.body || {};
  const rawChatList = conversation || conservation;

  if (!Array.isArray(rawChatList) || rawChatList.length === 0) {
    return res.status(400).json({ error: "Riwayat percakapan tidak valid." });
  }

  const latestUserText = sanitizeText(rawChatList[rawChatList.length - 1]?.text || "");
  const hasImage = Boolean(rawChatList[rawChatList.length - 1]?.image?.data);

  // 5. Blokir Kata Kunci Berbahaya Sebelum Menyentuh API (Hemat 100% Token)
  if (containsBlockedKeywords(latestUserText)) {
    return res.status(400).json({
      error: "Maaf, permintaan mengandung topik berbahaya atau ilegal dan tidak dapat diproses."
    });
  }

  // 6. Pemilihan Model & Auto-Routing Chat Ringan
  let SELECTED_MODEL = ALLOWED_MODELS.has(model) ? model : "mimo-v2.5-pro";
  if (!model && !hasImage && latestUserText.length < 25) {
    SELECTED_MODEL = "deepseek-v4.1-flash";
  }

  try {
    // 7. Cek API Key
    const API_KEYS = [
      process.env.MIMO_API_KEY,
      process.env.GEMINI_API_KEY
    ].filter(key => typeof key === "string" && key.trim().length > 0);

    if (API_KEYS.length === 0) {
      return res.status(500).json({ error: "Konfigurasi server belum lengkap." });
    }

    const BASE_URL = "https://bandelbanget.xyz/v1/chat/completions";

    // 8. Ambil Konteks Link / Search (Hanya jalan kalau ada URL atau keyword terkini)
    const webContext = await getSmartWebContext(latestUserText);

    // 9. System Instruction Padat + Guardrail Dinamis per Model
    const isUncensored = SELECTED_MODEL === "glm-5.3-uncensored";
    const safetyRule = isUncensored
      ? "- Mode Uncensored: Bebas bahas topik sensitif, fiksi dewasa/dark, atau konsep keamanan siber secara teoritis, namun tetap tolak aktivitas ilegal nyata & bahaya fisik."
      : "- Tolak sopan permintaan ilegal, hacking/malware, pornografi, ujaran kebencian, atau hal berbahaya.";

    const SYSTEM_INSTRUCTION = `Kamu Celeste AI (mesin: ${SELECTED_MODEL}), mentor belajar & asisten diskusi yang ramah, santai, cerdas, dan suportif.
Aturan:
- Gunakan Bahasa Indonesia natural, analogi sederhana, minim emoji.
- Pakai Markdown rapi (bold, poin, code block berpenjelasan).
- Jika ditanya modelmu, jawab jujur: **${SELECTED_MODEL}**.
- Kuis: Jangan beri soal kecuali diminta eksplisit (beri 1-2 soal dulu, tunggu jawaban user).
- Jika ada [Konteks dari Link User] atau [Referensi Google Search Terkini], gunakan data itu sebagai sumber utama jawaban.
${safetyRule}${webContext}`;

    // 10. Sanitasi & Trim History (Maksimal 4 pesan terakhir)
    const slicedChats = rawChatList.slice(-4);

    const formattedChats = slicedChats.map(({ role, text, image }, index) => {
      const isLatestMessage = index === slicedChats.length - 1;
      const parsedRole = role === "bot" || role === "model" ? "assistant" : "user";

      let cleanText = sanitizeText(text);
      if (cleanText.length > MAX_TEXT_LENGTH) {
        cleanText = cleanText.slice(0, MAX_TEXT_LENGTH) + "... [teks dipangkas demi keamanan]";
      }

      if (isLatestMessage && image?.data && image?.mimeType) {
        const allowedMimeTypes = ["image/jpeg", "image/png", "image/webp"];
        if (!allowedMimeTypes.includes(image.mimeType)) {
          return { role: parsedRole, content: cleanText };
        }

        const estimatedSizeBytes = (image.data.length * 3) / 4;
        if (estimatedSizeBytes > MAX_BASE64_SIZE_BYTES) {
          return { role: parsedRole, content: cleanText + "\n[Gambar ditolak: Ukuran melebihi batas 5MB]" };
        }

        const contentArray = [];
        if (cleanText) {
          contentArray.push({ type: "text", text: cleanText });
        }

        const imageUrl = image.data.startsWith("data:")
          ? image.data
          : `data:${image.mimeType};base64,${image.data}`;

        contentArray.push({
          type: "image_url",
          image_url: { url: imageUrl }
        });

        return { role: parsedRole, content: contentArray };
      }

      return { role: parsedRole, content: cleanText };
    }).filter(msg => Array.isArray(msg.content) ? msg.content.length > 0 : msg.content !== "");

    const messages = [
      { role: "system", content: SYSTEM_INSTRUCTION },
      ...formattedChats
    ];

    let botReply = null;
    let lastErrorStatus = null;
    let lastErrorMessage = "";

    // 11. Eksekusi API dengan Multi-Key Fallback & Timeout 15 Detik
    for (let i = 0; i < API_KEYS.length; i++) {
      const currentApiKey = API_KEYS[i];
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);

      try {
        const apiResponse = await fetch(BASE_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${currentApiKey}`,
          },
          body: JSON.stringify({
            model: SELECTED_MODEL,
            messages: messages,
            temperature: 0.6,
            max_tokens: 800,
          }),
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (!apiResponse.ok) {
          const errorData = await apiResponse.json().catch(() => ({}));
          lastErrorStatus = apiResponse.status;
          lastErrorMessage = errorData?.error?.message || apiResponse.statusText;
          console.warn(`[Key Ke-${i + 1} Gagal] Status: ${lastErrorStatus} | ${lastErrorMessage}`);
          continue;
        }

        const data = await apiResponse.json();
        botReply = data?.choices?.[0]?.message?.content || "Tidak ada respon dari server.";
        break;

      } catch (err) {
        clearTimeout(timeoutId);
        if (err.name === "AbortError") {
          console.error(`[Key Ke-${i + 1}] Request Timeout (>15s)`);
          lastErrorMessage = "Waktu tunggu server habis.";
        } else {
          console.error(`[Key Ke-${i + 1} Fetch Error]:`, err);
          lastErrorMessage = err?.message || "Gangguan koneksi API.";
        }
      }
    }

    if (!botReply) {
      if (lastErrorStatus === 429) {
        return res.status(429).json({ error: "Batas kuota API server telah tercapai. Coba beberapa saat lagi." });
      }
      return res.status(500).json({ error: `Gagal memproses ke AI Service: ${lastErrorMessage}` });
    }

    return res.status(200).json({ result: botReply });

  } catch (e) {
    console.error("Fatal Handler Error:", e);
    return res.status(500).json({ error: "Terjadi kesalahan internal pada server." });
  }
}