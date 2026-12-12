const { handleImageSimulation } = require("./image-simulation.cjs");
const { randomUUID } = require("node:crypto");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = __dirname;
loadEnv(path.join(ROOT, ".env"));

const PORT = Number(process.env.PORT || 8765);
const BASE_URL = normalizeBaseUrl(process.env.ANYTHINGLLM_URL || "http://localhost:3001");
const API_KEY = (process.env.ANYTHINGLLM_API_KEY || "").trim();
const WORKSPACE_SLUG = extractSlug(process.env.ANYTHINGLLM_WORKSPACE_SLUG || "");
const SIM_WORKSPACE_SLUG = extractSlug(process.env.SIM_WORKSPACE_SLUG || "") || WORKSPACE_SLUG;
const DEFAULT_CHAT_MODE = "automatic";

const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_CHARS = 18 * 1024 * 1024;
const CHAT_TIMEOUT_MS = 180_000;
const SIM_TIMEOUT_MS = 55_000;
const ASTRA_TOTAL_TIMEOUT_MS = 90_000;
const ASTRA_MAX_TOKENS = 11_000;
const ASTRA_JOB_RETENTION_MS = 15 * 60_000;
const ASTRA_JOB_LIMIT = 12;

const astraJobs = new Map();

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif", "image/bmp"]);
const DOCUMENT_EXTS = new Set([".txt", ".md", ".csv", ".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx"]);

const server = http.createServer(async (request, response) => {
  if (await handleImageSimulation(request, response)) return;
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Cache-Control", "no-store");

  const pathname = (request.url || "").split("?", 1)[0];

  if (request.method === "GET" && pathname === "/") return serveIndex(response);
  if (request.method === "GET" && pathname === "/lang-toggle.js") {
    return fs.readFile(path.join(ROOT, "lang-toggle.js"), (err, content) => {
      if (err) return sendJson(response, 404, { error: "Not found" });
      response.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      response.end(content);
    });
  }
  if (request.method === "GET" && pathname === "/favicon.ico") {
    response.writeHead(204);
    return response.end();
  }
  if (request.method === "GET" && pathname === "/api/health") return checkAnythingLlm(response);
  if (request.method === "POST" && pathname === "/api/chat") return chat(request, response);
  if (request.method === "POST" && pathname === "/api/astra-simulate") return startAstraSimulation(request, response);
  if (request.method === "GET" && pathname.startsWith("/api/astra-simulate/")) {
    return getAstraSimulation(pathname.slice("/api/astra-simulate/".length), response);
  }
  if (request.method === "POST" && pathname === "/api/simulate") return generateSimulation(request, response);
  if (request.method === "GET" && pathname.startsWith("/api/files/")) return proxyGeneratedFile(request, response);

  sendJson(response, 404, { error: "요청한 경로를 찾을 수 없습니다." });
});

async function checkAnythingLlm(response) {
  const missing = missingSettings();
  if (missing.length) return sendJson(response, 503, { connected: false, defaultChatMode: DEFAULT_CHAT_MODE, error: ".env 설정 필요: " + missing.join(", ") });
  try {
    const headers = { headers: { Authorization: "Bearer " + API_KEY } };
    const [authRes, wsRes] = await Promise.all([
      fetchWithTimeout(BASE_URL + "/api/v1/auth", headers, 5500),
      fetchWithTimeout(BASE_URL + "/api/v1/workspace/" + encodeURIComponent(WORKSPACE_SLUG), headers, 5500).catch(() => null),
    ]);
    if (!authRes.ok) return sendJson(response, 503, { connected: false, defaultChatMode: DEFAULT_CHAT_MODE, error: authError(authRes.status) });
    if (wsRes && wsRes.status === 404) return sendJson(response, 503, { connected: false, defaultChatMode: DEFAULT_CHAT_MODE, error: `워크스페이스 slug("${WORKSPACE_SLUG}")를 찾을 수 없습니다.` });
    let workspaceName = WORKSPACE_SLUG;
    let modelName = "";
    if (wsRes && wsRes.ok) {
      const wsJson = await wsRes.json().catch(() => ({}));
      const wsObj = Array.isArray(wsJson.workspace) ? wsJson.workspace[0] : (wsJson.workspace || wsJson);
      if (wsObj?.name) workspaceName = wsObj.name;
      if (wsObj?.chatModel) modelName = wsObj.chatModel;
    }
    return sendJson(response, 200, {
      connected: true, workspaceSlug: WORKSPACE_SLUG, workspaceName,
      modelName: modelName || "AnythingLLM 모델", defaultChatMode: DEFAULT_CHAT_MODE,
      separateSimWorkspace: Boolean(extractSlug(process.env.SIM_WORKSPACE_SLUG || "") && extractSlug(process.env.SIM_WORKSPACE_SLUG || "") !== WORKSPACE_SLUG),
    });
  } catch (_) {
    return sendJson(response, 503, { connected: false, defaultChatMode: DEFAULT_CHAT_MODE, error: "AnythingLLM 서버(Docker :3001)에 연결할 수 없습니다." });
  }
}

async function chat(request, response) {
  const missing = missingSettings();
  if (missing.length) return sendJson(response, 503, { error: `.env 설정이 필요합니다: ${missing.join(", ")}` });

  try {
    const body = await readJson(request);
    const attachments = normalizeAttachments(body.attachments);
    let message = typeof body.message === "string" ? body.message.trim() : "";
    const studyLevel = normalizeStudyLevel(body.studyLevel);
    const language = body.language === "en" ? "en" : "ko";
    const sessionId = typeof body.sessionId === "string" && body.sessionId.trim()
      ? body.sessionId.trim().slice(0, 128) : "organ-systems-study-v2";

    if (!message && attachments.length) message = defaultMessageFor(attachments);
    if (!message) return sendJson(response, 400, { error: language === "en" ? "Please enter a question." : "질문을 입력해 주세요." });

    const payload = {
      message: addStudyLevelGuidance(prepareChatMessage(message), studyLevel, language),
      mode: "automatic",
      sessionId,
    };
    if (attachments.length) payload.attachments = attachments;

    const endpoint = `${BASE_URL}/api/v1/workspace/${encodeURIComponent(WORKSPACE_SLUG)}/chat`;
    const upstream = await fetchWithTimeout(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }, CHAT_TIMEOUT_MS);

    const raw = await upstream.text();
    let data = {};
    try { data = JSON.parse(raw); } catch {}

    if (!upstream.ok) {
      return sendJson(response, upstream.status === 429 ? 429 : 502, {
        error: formatUpstreamError(upstream.status, data.error || data.message || raw.slice(0, 260)),
      });
    }
    if (data.error && !data.textResponse) {
      return sendJson(response, isQuotaText(data.error) ? 429 : 502, { error: formatUpstreamError(200, data.error) });
    }

    const files = collectReplyFiles(data);
    let textResponse = stripThinkingBlocks(typeof data.textResponse === "string" ? data.textResponse : "");
    if (isEmbeddedModelError(textResponse)) {
      return sendJson(response, isQuotaText(textResponse) ? 429 : 502, { error: formatUpstreamError(200, textResponse) });
    }
    if (!files.length && wantsGeneratedFile(message)) {
      const generated = makeDownloadableFile(message, textResponse);
      if (generated) {
        files.push(generated);
        textResponse = language === "en"
          ? "The requested file has been generated and attached below."
          : "요청하신 파일을 만들어 첨부했습니다. 아래에서 다운로드할 수 있습니다.";
      }
    }
    if (!textResponse && files.length) textResponse = language === "en" ? "File attached." : "파일을 첨부했습니다.";
    if (!textResponse) {
      return sendJson(response, 502, { error: "AnythingLLM 응답이 비어 있습니다. 워크스페이스 모델 설정을 확인해 주세요." });
    }

    sendJson(response, 200, { textResponse, files, sources: collectSources(data), mode: "automatic", studyLevel });
  } catch (error) {
    if (error.name === "AbortError") return sendJson(response, 504, { error: "응답 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요." });
    if (error.name === "PayloadTooLargeError") return sendJson(response, 413, { error: "첨부 파일이 너무 큽니다." });
    if (error instanceof SyntaxError) return sendJson(response, 400, { error: "잘못된 요청 형식입니다." });
    console.error("채팅 연결 오류:", error.message);
    sendJson(response, 502, { error: "AnythingLLM 서버(Docker :3001)에 연결할 수 없습니다." });
  }
}

/* =========================================================================
   GPT-6.3 Astra 단독 고정 · 메커니즘 중심 60fps 엔진 v3 (밝은 앱 톤)
   ========================================================================= */
function pruneAstraJobs() {
  const now = Date.now();
  for (const [id, job] of astraJobs) {
    if (job.finishedAt && now - job.finishedAt >= ASTRA_JOB_RETENTION_MS) astraJobs.delete(id);
  }
  while (astraJobs.size >= ASTRA_JOB_LIMIT) {
    const oldest = [...astraJobs.values()].find((j) => j.finishedAt);
    if (!oldest) break;
    astraJobs.delete(oldest.id);
  }
}

async function startAstraSimulation(request, response) {
  try {
    const body = await readJson(request);
    const topic = typeof body.topic === "string" ? body.topic.trim().slice(0, 320) : "";
    const studyLevel = normalizeStudyLevel(body.studyLevel);
    const language = body.language === "en" ? "en" : "ko";
    const context = simulationField(body.context, 2_000);

    if (!topic) {
      return sendJson(response, 400, {
        error: language === "en" ? "Please enter a simulation topic." : "시뮬레이션 주제를 입력해 주세요.",
      });
    }
    const openAiKey = String(process.env.IMAGE_SIM_API_KEY || process.env.OPENAI_API_KEY || "").trim();
    if (!openAiKey) {
      return sendJson(response, 503, {
        error: language === "en"
          ? "IMAGE_SIM_API_KEY is not configured in Railway Variables."
          : "Railway 변수에 IMAGE_SIM_API_KEY가 설정되어 있지 않습니다.",
      });
    }

    pruneAstraJobs();
    const model = String(process.env.ASTRA_SIM_MODEL || "gpt-6.3-astra").trim();
    const id = randomUUID();
    const job = { id, status: "thinking", model, chars: 0, topic, createdAt: Date.now() };
    astraJobs.set(id, job);

    sendJson(response, 202, { id: job.id, status: job.status, model: job.model, chars: 0 });
    void runAstraMechanismJob(job, openAiKey, model, { topic, studyLevel, language, context });
  } catch (error) {
    if (error instanceof SyntaxError) return sendJson(response, 400, { error: "잘못된 요청 형식입니다." });
    return sendJson(response, 500, { error: "시뮬레이션 요청을 시작하지 못했습니다." });
  }
}

function getAstraSimulation(rawId, response) {
  const job = astraJobs.get(String(rawId || "").trim());
  if (!job) {
    return sendJson(response, 404, { error: "시뮬레이션 작업 기록을 찾을 수 없습니다. 다시 생성해 주세요." });
  }
  const out = { id: job.id, status: job.status, model: job.model, chars: job.chars || 0, topic: job.topic };
  if (job.html) out.html = job.html;
  if (job.error) out.error = job.error;
  return sendJson(response, 200, out);
}

async function runAstraMechanismJob(job, apiKey, model, params) {
  const { topic, studyLevel, language, context } = params;
  const deadline = Date.now() + ASTRA_TOTAL_TIMEOUT_MS;

  try {
    const { systemPrompt, userPrompt } = buildMechanismSimPrompts(topic, studyLevel, language, context);
    const { text: rawOutput, finishReason } = await callAstraHtmlStrict(
      apiKey, model, systemPrompt, userPrompt, deadline,
      (chars) => { job.status = "coding"; job.chars = chars; }
    );

    const cleaned = stripThinkingBlocks(rawOutput);
    const extracted = extractHtmlCode(cleaned);

    if (!extracted || extracted.length < 500 || extracted.length > 850_000 || !/<(?:canvas|svg)\b/i.test(extracted)) {
      const reason = !cleaned
        ? (finishReason === "length" ? "토큰 한도 도달로 응답 비어 있음" : "응답 비어 있음")
        : finishReason === "length"
          ? "코드 출력이 중간에 잘림"
          : "시각화 요소(Canvas/SVG) 누락";
      console.warn("[Astra Sim 실패]", JSON.stringify({ model, finishReason, rawLen: cleaned.length, preview: cleaned.slice(0, 220) }));
      throw new Error(language === "en"
        ? `Incomplete simulation generated (${reason}). Please click Regenerate.`
        : `완성된 시뮬레이션을 생성하지 못했습니다 (${reason}). 다시 생성 버튼을 눌러 주세요.`);
    }

    job.html = injectCanvasSafetyShim(extracted, language);
    job.model = model;
    job.status = "complete";
  } catch (err) {
    console.warn("Astra 메커니즘 시뮬레이션 실패:", model, err?.message || err);
    job.status = "failed";
    job.error = formatOpenAiErrorMessage(err, model, language);
  } finally {
    job.finishedAt = Date.now();
  }
}

function buildMechanismSimPrompts(topic, studyLevel, language, context) {
  const isEn = language === "en";
  const levelSpec = isEn
    ? (studyLevel === "middle"
        ? "Middle School Science level: use intuitive everyday cause-and-effect wording. Avoid advanced terms like ATP, ADH, membrane potential, or negative feedback."
        : "High School Biology level: accurately model physiological mechanisms, enzymes/hormones, transport directions, barriers, and organ-system integration.")
    : (studyLevel === "middle"
        ? "중학교 과학 수준: 쉬운 우리말과 직관적인 원인과 결과 흐름으로 설명하세요. ATP, ADH, 막전위, 음성 피드백 등 고등 전문 용어는 쓰지 마세요."
        : "고등학교 생명과학 수준: 핵심 생리 기전, 효소·호르몬 활성화, 물질 이동 방향과 차단 장벽, 기관계 통합 원리를 과학적으로 정확하게 구현하세요.");

  const systemPrompt = [
    "You are an elite medical textbook illustrator and interactive physiology simulation engineer.",
    "Create ONE complete, self-contained, ultra-smooth 60fps HTML5 interactive human biology simulation.",
    "STRICT OUTPUT RULE: Output ONLY raw HTML starting with <!doctype html> and ending with </html>. No Markdown code fences, no commentary.",
    "KEEP CODE CLEAN & RELIABLE: Target ~240–350 clean, bug-free lines so it generates fast within 60 seconds and never cuts off.",
    "SCOPE RULE: Everyday foods, drinks, or stimuli affecting human organs (coffee/caffeine on stomach acid/gastrin/LES, salty food on kidneys, exercise on heart/lungs, alcohol in liver) and all molecular/cellular/organ physiology topics (pepsin digesting protein chains, intestinal villi capillary vs lacteal absorption, glomerular filtration, gas exchange) are CORE topics—always build an accurate, vivid mechanism simulation.",
    "",
    "1. VISUAL THEME (Bright Medical Textbook App Tone — Match Parent Web App):",
    "- Light soft cool-slate background (#f4f8fb), crisp white cards (#ffffff, border #d5e3ec, subtle soft shadow), deep teal primary accent (#0f766e / #14b8a6), crisp slate typography (#102333 primary, #4b6376 secondary). NEVER use dark navy/black neon themes.",
    "- Canvas backdrop: bright clean laboratory off-white/pale blue-gray gradient (#fafdff to #eef5f9) with subtle framing so warm anatomical colors pop cleanly.",
    "- Textbook Anatomy Palette: warm coral/salmon organs (#e88378, #d45d55), rich arterial red (#dc2626), venous blue (#2563eb), golden lacteal/bile (#d97706 / #f59e0b), soft mucosal folds (#f6b8ad), crisp teal/emerald enzymes and signals (#0d9488).",
    "",
    "2. ELEVATED 2.5D TEXTBOOK ILLUSTRATION QUALITY (NOT flat stick/box vectors):",
    "- Draw MULTI-LAYERED anatomy: outer serosa wall -> muscle layer -> folded mucosa / epithelial cell row (with visible cell borders & subtle nuclei where appropriate) -> shaded inner lumen.",
    "- Give tubular organs, vessels, villi, and chambers 3-stop cylindrical shading (soft specular highlight, mid tissue tone, deeper inner shadow) plus clean darker anatomical outlines (1.5–2px).",
    "- Use a CLEAN INSET MAGNIFICATION (circular zoom callout) whenever cellular/molecular mechanisms occur inside a larger organ (e.g., show small stomach/intestine silhouette on one corner and zoom tightly into gastric glands/lumen, 2–3 intestinal villi with red capillary network & central yellow lacteal, or glomerular filtration membrane).",
    "- Place crisp, non-overlapping anatomical labels with thin leader lines on the canvas, plus a clean color-coded substance legend bar directly below or inside the bottom margin.",
    "",
    "3. MECHANISM-FIRST ANIMATION RULES (TAILOR TO TOPIC — NO POINTLESS WOBBLING):",
    "- Mechanical Motion Topics (heartbeat, stomach churning, esophageal peristalsis, breathing): smoothly deform/contract the actual muscular wall paths and open/close valves or sphincters.",
    "- Enzymatic / Chemical Breakdown Topics (e.g., pepsin breaking proteins, amylase, bile emulsification): KEEP background tissue completely steady (NO pointless wobbling!). Explicitly animate enzyme activation (e.g., HCl converting pepsinogen to active pepsin) and draw LONG BEADED POLYMER CHAINS (linked amino acid/glucose beads) that physically dock with enzymes, CLEAVE/SNIP bonds with a subtle flash, and drift away as shorter polypeptide/maltose fragments!",
    "- Selective Transport / Branching / Barrier Topics (e.g., intestinal villi absorption, glomerular filtration, alveolar diffusion): KEEP tissue steady and draw exact structural paths—water-soluble nutrients (glucose, amino acids) crossing epithelium into the RED CAPILLARY NETWORK while fat-soluble nutrients enter the CENTRAL YELLOW LACTEAL; in glomerular filtration, water/small solutes pass through fenestrations into Bowman's capsule while large plasma proteins and biconcave RBCs visibly COLLIDE & BOUNCE OFF the barrier and continue down the efferent arteriole!",
    "- Always make cause-and-effect, direction arrows, and biological accuracy unmistakable at a glance.",
    "",
    "4. INTERACTIVE LAYOUT & TOPIC-SPECIFIC SLIDERS:",
    "- Clean responsive 2-column grid (left ~58%: HiDPI Canvas + compact control bar + 1–2 topic-relevant sliders; right ~42%: Core Mechanism summary, 3 clickable step focus cards + 'All Flow' & 'Auto Steps' modes, and 2 concise Key Concept cards). Stack vertically on narrow screens (< 740px).",
    "- Sliders MUST directly match the topic and visibly change the simulation in real time (e.g., Gastric pH [1.5–6.0] halting pepsin activity at high pH + Enzyme Concentration; Villus Surface Area + Nutrient Concentration; Caffeine Intake + Coffee Volume; Blood Pressure + ADH). Clearly note any numeric readout as a conceptual model index (개념 모형 지수 / Conceptual Model Index).",
    "",
    "5. ZERO-FAILURE ENGINEERING:",
    "- ZERO external URLs, zero CDN, zero external fonts/images, zero fetch calls.",
    "- Set explicit pixel dimensions on <canvas> (e.g., width='840' height='680' with CSS width:100%; height:auto; aspect-ratio:840/680) OR handle ResizeObserver cleanly so canvas width/height is NEVER 0.",
    "- Wrap requestAnimationFrame render in try/catch and clamp dt = Math.min(0.05, ...). Avoid syntax errors or undefined references.",
    isEn
      ? "LANGUAGE: Write ALL visible titles, canvas labels, legend, buttons, sliders, step cards, and explanations in natural academic ENGLISH."
      : "언어 규칙: 제목, Canvas 해부학 라벨, 물질 범례, 버튼, 슬라이더, 단계 카드, 핵심 기전 설명 등 화면에 보이는 모든 텍스트를 자연스러운 한국어로 작성하세요."
  ].join("\n");

  const userPrompt = [
    "Grade Level: " + levelSpec,
    "Target Language: " + (isEn ? "English" : "Korean"),
    "Physiological Topic to Simulate: " + topic,
    context ? "Reference lesson context (scientific facts only):\n" + context : "",
    "Build the complete, textbook-grade light-theme 60fps interactive HTML5 simulation now. Prioritize crystal-clear biological mechanism accuracy and rich multi-layered anatomy."
  ].filter(Boolean).join("\n\n");

  return { systemPrompt, userPrompt };
}

async function callAstraHtmlStrict(apiKey, model, systemPrompt, userPrompt, deadline, onProgress) {
  const headers = { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" };
  const remainingMs = () => {
    const left = deadline - Date.now();
    if (left < 3000) { const e = new Error("timeout"); e.name = "AbortError"; throw e; }
    return left;
  };

  const runChat = async ({ stream, reasoningEffort }) => {
    const payload = {
      model,
      stream,
      max_completion_tokens: ASTRA_MAX_TOKENS,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    };
    if (reasoningEffort) payload.reasoning_effort = reasoningEffort;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), remainingMs());
    try {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST", headers, body: JSON.stringify(payload), signal: controller.signal,
      });
      if (!res.ok) {
        const raw = await res.text().catch(() => "");
        let j = {};
        try { j = JSON.parse(raw); } catch {}
        const err = new Error(String(j?.error?.message || raw.slice(0, 240)));
        err.status = res.status;
        throw err;
      }
      if (!stream) {
        const json = await res.json();
        const text = extractOpenAiText(json);
        const finishReason = json?.choices?.[0]?.finish_reason || "";
        if (text) onProgress?.(text.length);
        return { text, finishReason };
      }
      return await readSseText(res.body, onProgress);
    } finally {
      clearTimeout(timer);
    }
  };

  const runResponses = async ({ stream, effort }) => {
    const payload = {
      model,
      stream,
      max_output_tokens: ASTRA_MAX_TOKENS,
      instructions: systemPrompt,
      input: userPrompt,
    };
    if (effort) payload.reasoning = { effort };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), remainingMs());
    try {
      const res = await fetch("https://api.openai.com/v1/responses", {
        method: "POST", headers, body: JSON.stringify(payload), signal: controller.signal,
      });
      if (!res.ok) {
        const raw = await res.text().catch(() => "");
        let j = {};
        try { j = JSON.parse(raw); } catch {}
        const err = new Error(String(j?.error?.message || raw.slice(0, 240)));
        err.status = res.status;
        throw err;
      }
      if (!stream) {
        const json = await res.json();
        const text = extractOpenAiText(json);
        const finishReason = json?.incomplete_details?.reason || json?.status || "";
        if (text) onProgress?.(text.length);
        return { text, finishReason };
      }
      return await readSseText(res.body, onProgress);
    } finally {
      clearTimeout(timer);
    }
  };

  let result;
  try {
    result = await runChat({ stream: true, reasoningEffort: "low" });
    if (!result.text.trim() && deadline - Date.now() > 10_000) {
      result = await runChat({ stream: false, reasoningEffort: "low" });
    }
    return result;
  } catch (err) {
    const msg = String(err?.message || "");
    if (err.status === 404 || (err.status === 400 && /responses|not a chat model/i.test(msg))) {
      try {
        result = await runResponses({ stream: true, effort: "low" });
        if (!result.text.trim() && deadline - Date.now() > 10_000) {
          result = await runResponses({ stream: false, effort: "low" });
        }
        return result;
      } catch (rErr) {
        const rMsg = String(rErr?.message || "");
        if (rErr.status === 400 && /stream|verif|reasoning|effort/i.test(rMsg)) {
          return await runResponses({
            stream: !/stream|verif/i.test(rMsg),
            effort: /reasoning|effort/i.test(rMsg) ? "" : "low",
          });
        }
        throw rErr;
      }
    }
    if (err.status === 400 && /stream|verif|reasoning_effort|unsupported/i.test(msg)) {
      return await runChat({
        stream: !/stream|verif/i.test(msg),
        reasoningEffort: /reasoning_effort|unsupported/i.test(msg) ? "" : "low",
      });
    }
    throw err;
  }
}

function injectCanvasSafetyShim(html, language) {
  const errTitle = language === "en" ? "Rendering error detected. Please click Regenerate." : "화면 렌더링 중 오류가 발생했습니다. 다시 생성 버튼을 눌러 주세요.";
  const shim = [
    "<style>canvas{max-width:100%;display:block;}</style>",
    "<script>",
    "(function(){",
    "  if(window.CanvasRenderingContext2D && !CanvasRenderingContext2D.prototype.roundRect){",
    "    CanvasRenderingContext2D.prototype.roundRect=function(x,y,w,h,r){",
    "      var rad=Array.isArray(r)?(r[0]||0):(r||0);",
    "      if(rad>Math.min(w,h)/2) rad=Math.min(w,h)/2;",
    "      this.beginPath();this.moveTo(x+rad,y);this.arcTo(x+w,y,x+w,y+h,rad);this.arcTo(x+w,y+h,x,y+h,rad);",
    "      this.arcTo(x,y+h,x,y,rad);this.arcTo(x,y,x+w,y,rad);this.closePath();return this;",
    "    };",
    "  }",
    "  window.addEventListener('DOMContentLoaded',function(){",
    "    document.querySelectorAll('canvas').forEach(function(c){",
    "      var rect=c.getBoundingClientRect();",
    "      if(rect.height<80 && c.parentElement){ c.style.minHeight='340px'; }",
    "      if(!c.width||c.width<10) c.width=840;",
    "      if(!c.height||c.height<10) c.height=640;",
    "    });",
    "    setTimeout(function(){ window.dispatchEvent(new Event('resize')); }, 80);",
    "    setTimeout(function(){ window.dispatchEvent(new Event('resize')); }, 320);",
    "  });",
    "  window.addEventListener('error',function(ev){",
    "    if(document.getElementById('__simErrBanner')) return;",
    "    var b=document.createElement('div'); b.id='__simErrBanner';",
    "    b.style.cssText='position:fixed;bottom:10px;left:12px;right:12px;padding:8px 12px;border-radius:10px;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;font:600 12px sans-serif;z-index:9999;';",
    "    b.textContent=" + JSON.stringify(errTitle) + " + (ev&&ev.message?(' ('+ev.message.slice(0,90)+')'):'');",
    "    if(document.body) document.body.appendChild(b);",
    "  });",
    "})();",
    "</scr" + "ipt>"
  ].join("");

  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, "<head$1>" + shim);
  }
  return shim + html;
}

async function readSseText(body, onProgress) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let fullText = "";
  let finishReason = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("data:")) continue;
      const dataStr = trimmed.slice(5).trim();
      if (dataStr === "[DONE]") continue;
      let chunk;
      try { chunk = JSON.parse(dataStr); } catch { continue; }

      if (chunk?.choices?.[0]?.finish_reason) {
        finishReason = chunk.choices[0].finish_reason;
      } else if (chunk?.response?.incomplete_details?.reason) {
        finishReason = chunk.response.incomplete_details.reason;
      }

      let piece = "";
      if (chunk?.type === "response.output_text.delta" && typeof chunk.delta === "string") {
        piece = chunk.delta;
      } else if (chunk?.type === "response.output_text.done" && !fullText && typeof chunk.text === "string") {
        piece = chunk.text;
      } else if (chunk?.type === "response.completed" && !fullText && chunk.response) {
        piece = extractOpenAiText(chunk.response);
      } else {
        const delta = chunk?.choices?.[0]?.delta?.content;
        if (typeof delta === "string") piece = delta;
        else if (Array.isArray(delta)) piece = delta.map((p) => (typeof p === "string" ? p : p?.text || "")).join("");
      }
      if (piece) {
        fullText += piece;
        onProgress?.(fullText.length);
      }
    }
  }
  return { text: fullText, finishReason };
}

function extractOpenAiText(data) {
  if (!data || typeof data !== "object") return "";
  if (typeof data.output_text === "string" && data.output_text.trim()) return data.output_text;
  const choiceContent = data.choices?.[0]?.message?.content;
  if (typeof choiceContent === "string" && choiceContent.trim()) return choiceContent;
  if (Array.isArray(choiceContent)) {
    const joined = choiceContent.map((p) => (typeof p === "string" ? p : p?.text || "")).join("");
    if (joined.trim()) return joined;
  }
  if (Array.isArray(data.output)) {
    const parts = [];
    for (const item of data.output) {
      if (Array.isArray(item?.content)) {
        for (const c of item.content) if (typeof c?.text === "string") parts.push(c.text);
      }
    }
    if (parts.join("").trim()) return parts.join("");
  }
  return "";
}

function formatOpenAiErrorMessage(err, model, language) {
  const isEn = language === "en";
  const status = err?.status;
  const msg = String(err?.message || "");
  if (status === 401) {
    return isEn ? "Invalid OpenAI API key. Check IMAGE_SIM_API_KEY." : "OpenAI API 키가 올바르지 않습니다. Railway의 IMAGE_SIM_API_KEY를 확인해 주세요.";
  }
  if (status === 429) {
    return isEn ? "OpenAI API rate limit reached. Please try again shortly." : "OpenAI API 요청 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.";
  }
  if (err?.name === "AbortError" || /timeout|abort/i.test(msg)) {
    return isEn
      ? `${model} exceeded the 90s limit. Please click Regenerate to try again.`
      : `${model} 생성이 90초 제한을 초과했습니다. 다시 생성 버튼을 눌러 재시도해 주세요.`;
  }
  return isEn ? `Simulation error (${model}): ${msg.slice(0, 180)}` : `시뮬레이션 오류 (${model}): ${msg.slice(0, 180)}`;
}

async function generateSimulation(request, response) {
  const missing = missingSettings();
  if (missing.length) return sendJson(response, 503, { error: `.env 설정이 필요합니다: ${missing.join(", ")}` });
  try {
    const body = await readJson(request);
    const topic = typeof body.topic === "string" ? body.topic.trim() : "";
    const studyLevel = normalizeStudyLevel(body.studyLevel);
    const language = body.language === "en" ? "en" : "ko";
    const context = simulationField(body.context, 3_600);
    if (!topic) return sendJson(response, 400, { error: language === "en" ? "Please enter a topic." : "시뮬레이션 주제를 입력해 주세요." });

    const levelLabel = language === "en"
      ? (studyLevel === "middle" ? "middle school science" : "high school biology")
      : (studyLevel === "middle" ? "중학교 과학" : "고등학교 생명과학");
    const slug = SIM_WORKSPACE_SLUG || WORKSPACE_SLUG;
    const upstream = await fetchWithTimeout(`${BASE_URL}/api/v1/workspace/${encodeURIComponent(slug)}/chat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: `Design a complete HTML5 biology simulation (${levelLabel}) about: ${topic}\n${context}`,
        mode: "chat",
        sessionId: `sim-organ-${Date.now()}`,
      }),
    }, SIM_TIMEOUT_MS);

    const raw = await upstream.text();
    let data = {};
    try { data = JSON.parse(raw); } catch {}
    if (!upstream.ok) return sendJson(response, 502, { error: formatUpstreamError(upstream.status, data.error || raw.slice(0, 220)) });
    const html = extractHtmlCode(stripThinkingBlocks(data.textResponse || ""));
    if (!html) return sendJson(response, 502, { error: "완성형 HTML 시뮬레이션을 생성하지 못했습니다." });
    sendJson(response, 200, { html: injectCanvasSafetyShim(html, language), topic });
  } catch (error) {
    sendJson(response, error.name === "AbortError" ? 504 : 502, { error: "시뮬레이션 생성 중 오류가 발생했습니다." });
  }
}

function simulationField(value, limit) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}
function stripThinkingBlocks(rawText) {
  return String(rawText || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<thought>[\s\S]*?<\/thought>/gi, "").trim();
}
function isQuotaText(text) {
  return /quota|rate.?limit|429|resource_exhausted|limit:\s*0/i.test(String(text || ""));
}
function isEmbeddedModelError(text) {
  return /The agent model failed to respond|Gemini error:|You exceeded your current quota|RESOURCE_EXHAUSTED/i.test(String(text || ""));
}
function formatUpstreamError(status, detail) {
  const msg = String(detail || "");
  if (status === 401 || status === 403) return authError(status);
  if (status === 404) return `워크스페이스 slug("${WORKSPACE_SLUG}")를 찾을 수 없습니다.`;
  if (/limit:\s*0/i.test(msg)) return "현재 AI 모델의 API 한도가 0입니다. AnythingLLM 설정을 확인해 주세요.";
  if (isQuotaText(msg)) return "AI 제공자의 API 호출 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.";
  if (/The agent model failed to respond/i.test(msg)) return "AnythingLLM 에이전트 모델 응답에 실패했습니다.";
  return `AnythingLLM 오류 (HTTP ${status}): ${msg.slice(0, 220) || "알 수 없는 오류"}`;
}
function collectSources(data) {
  if (!Array.isArray(data.sources)) return [];
  const seen = new Set(), list = [];
  for (const src of data.sources) {
    const title = String(src?.title || src?.name || "").trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    list.push(title);
  }
  return list.slice(0, 5);
}
function extractHtmlCode(rawText) {
  const text = String(rawText || "");
  const htmlFence = text.match(/```(?:html|htm)\s*([\s\S]*?)```/i);
  if (htmlFence && htmlFence[1].trim().length > 80) return ensureFullHtmlDocument(htmlFence[1].trim());
  const genericFence = text.match(/```\s*([\s\S]*?)```/);
  if (genericFence && /<(?:!doctype\s+html|html|body|canvas|svg|script)/i.test(genericFence[1])) {
    return ensureFullHtmlDocument(genericFence[1].trim());
  }
  const rawHtml = text.match(/(<!doctype\s+html[\s\S]*<\/html>|<html[\s\S]*<\/html>)/i);
  return rawHtml ? rawHtml[1].trim() : "";
}
function ensureFullHtmlDocument(snippet) {
  if (/<html[\s>]/i.test(snippet)) return snippet;
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;">${snippet}</body></html>`;
}
function normalizeStudyLevel(raw) {
  return ["middle", "middle-school", "junior"].includes(String(raw || "").trim().toLowerCase()) ? "middle" : "high";
}
function addStudyLevelGuidance(message, level, language = "ko") {
  if (language === "en") {
    const enInst = level === "middle"
      ? "Answer in clear, natural English at a middle school science level. Avoid advanced high-school terms like ATP, ADH, membrane potential, or negative feedback."
      : "Answer in clear, academic English at a high school biology level. Cover core concepts, physiological mechanisms, and organ system integration.";
    return `[RESPONSE LANGUAGE: ENGLISH | Grade Level: ${level}]\n${enInst}\nUse retrieved Korean RAG documents as your scientific source and translate terms accurately into English.\nKeep [VISUAL: ...] and [SIM_TOPIC: ...] tags at the end.\n\nStudent Question:\n${message}`;
  }
  const koInst = level === "middle"
    ? "중학교 과학 수준으로 답하세요. 쉬운 인과관계로 설명하고 ATP, ADH, 막전위, 음성 피드백 등 고등 전문 용어는 쓰지 마세요."
    : "고등학교 생명과학 수준으로 답하세요. 핵심 개념, 생리학적 기전, 실제 상황 적용 순서로 설명하세요.";
  return `[학습 수준: ${level}]\n${koInst}\n검색된 RAG 자료를 우선 참고하고, 실제 검색 결과에 포함된 문서명만 출처로 표시하세요.\n\n학생 질문:\n${message}`;
}
function normalizeBaseUrl(raw) {
  let u = String(raw || "").trim() || "http://localhost:3001";
  const wsIndex = u.indexOf("/workspace/");
  if (wsIndex > 0) u = u.slice(0, wsIndex);
  return u.replace(/\/+$/, "");
}
function extractSlug(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/\/workspace\/([^/?#]+)/i);
  return m ? decodeURIComponent(m[1]).trim() : s.replace(/^\/+|\/+$/g, "");
}
function normalizeAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  const list = [];
  for (const item of raw) {
    if (list.length >= MAX_ATTACHMENTS || !item || typeof item !== "object") continue;
    const name = safeFileName(item.name);
    const contentString = typeof item.contentString === "string" ? item.contentString : "";
    if (!name || !isBase64DataUrl(contentString) || contentString.length > MAX_ATTACHMENT_CHARS) continue;
    const ext = path.extname(name).toLowerCase();
    const mime = String(item.mime || "").toLowerCase().trim();
    if (IMAGE_MIMES.has(mime) || mime.startsWith("image/")) {
      list.push({ name, mime: mime === "image/jpg" ? "image/jpeg" : mime, contentString });
    } else if (DOCUMENT_EXTS.has(ext)) {
      list.push({ name, mime: "application/anythingllm-document", contentString });
    }
  }
  return list;
}
function collectReplyFiles(data) {
  const files = [], seen = new Set(), outputs = [];
  if (Array.isArray(data.outputs)) outputs.push(...data.outputs);
  if (data.output) outputs.push(data.output);
  for (const item of outputs) {
    const f = fileFromOutput(item);
    if (f && !seen.has(f.url)) { seen.add(f.url); files.push(f); }
  }
  for (const f of filesFromText(typeof data.textResponse === "string" ? data.textResponse : "")) {
    if (!seen.has(f.url)) { seen.add(f.url); files.push(f); }
  }
  return files.slice(0, MAX_ATTACHMENTS);
}
function fileFromOutput(item) {
  if (!item) return null;
  if (typeof item === "string") return fileFromStorage(item, item);
  const p = item.payload && typeof item.payload === "object" ? { ...item, ...item.payload } : item;
  const storageName = safeStorageName(p.storageFilename || storageNameFromUrl(p.url));
  if (storageName) {
    const name = safeFileName(p.filename || p.name || storageName);
    const kind = item.type === "imageGenerationCard" || isImageName(name) || isImageName(storageName) ? "image" : "document";
    return { name, kind, mime: mimeFromName(name || storageName), size: Number(p.fileSize) || 0, url: `/api/files/${encodeURIComponent(storageName)}?name=${encodeURIComponent(name)}` };
  }
  const dataUrl = [p.contentString, p.image].find((v) => typeof v === "string" && isBase64DataUrl(v));
  if (!dataUrl) return null;
  const name = safeFileName(p.filename || p.name || "attachment");
  return {
    name,
    kind: isImageName(name) || String(p.mime || "").startsWith("image/") || dataUrl.startsWith("data:image/") ? "image" : "document",
    mime: p.mime || mimeFromDataUrl(dataUrl) || mimeFromName(name),
    size: Number(p.fileSize) || 0,
    url: dataUrl,
  };
}
function filesFromText(text) {
  const files = [];
  let match, idx = 1;
  const imgRe = /!\[[^\]]*\]\((data:image\/[a-z0-9.+-]+;base64,[^)]+)\)/gi;
  while ((match = imgRe.exec(text))) {
    files.push({ name: `image-${idx++}.png`, kind: "image", mime: mimeFromDataUrl(match[1]), size: 0, url: match[1] });
  }
  const genRe = /generated-files\/([A-Za-z0-9._-]+)/gi;
  while ((match = genRe.exec(text))) {
    const st = safeStorageName(match[1]);
    if (!st) continue;
    const name = safeFileName(st);
    files.push({ name, kind: isImageName(name) ? "image" : "document", mime: mimeFromName(name), size: 0, url: `/api/files/${encodeURIComponent(st)}?name=${encodeURIComponent(name)}` });
  }
  return files;
}
function fileFromStorage(storageName, displayName) {
  const st = safeStorageName(storageName);
  if (!st) return null;
  const name = safeFileName(displayName || st);
  return { name, kind: isImageName(name) || isImageName(st) ? "image" : "document", mime: mimeFromName(name || st), size: 0, url: `/api/files/${encodeURIComponent(st)}?name=${encodeURIComponent(name)}` };
}
async function proxyGeneratedFile(request, response) {
  const missing = missingSettings();
  if (missing.length) return sendJson(response, 503, { error: `.env 설정 필요: ${missing.join(", ")}` });
  let parsed;
  try { parsed = new URL(request.url, "http://127.0.0.1"); } catch { return sendJson(response, 400, { error: "잘못된 요청입니다." }); }
  const st = safeStorageName(decodeURIComponent(parsed.pathname.slice("/api/files/".length)));
  if (!st) return sendJson(response, 400, { error: "잘못된 파일 이름입니다." });
  const name = safeFileName(parsed.searchParams.get("name") || st);
  try {
    const up = await fetchWithTimeout(`${BASE_URL}/api/v1/document/generated-files/${encodeURIComponent(st)}`, { headers: { Authorization: `Bearer ${API_KEY}` } }, 60_000);
    if (!up.ok) return sendJson(response, up.status === 404 ? 404 : 502, { error: "파일을 받지 못했습니다." });
    const buf = Buffer.from(await up.arrayBuffer());
    const enc = encodeURIComponent(name).replace(/['()]/g, escape);
    response.writeHead(200, {
      "Content-Type": (up.headers.get("content-type") || mimeFromName(name)).split(";")[0].trim(),
      "Content-Disposition": `inline; filename="${enc}"; filename*=UTF-8''${enc}`,
      "Content-Length": buf.length, "Cache-Control": "no-store",
    });
    response.end(buf);
  } catch (e) {
    sendJson(response, e.name === "AbortError" ? 504 : 502, { error: "파일 전달 중 오류가 발생했습니다." });
  }
}
function safeStorageName(v) {
  const b = path.basename(String(v || "")).replace(/[\u0000-\u001f]/g, "");
  return !b || b.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/.test(b) ? "" : b;
}
function storageNameFromUrl(v) {
  const m = typeof v === "string" ? v.match(/generated-files\/([^/?#]+)/i) : null;
  return m ? decodeURIComponent(m[1]) : "";
}
function isImageName(n) { return [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(path.extname(String(n || "")).toLowerCase()); }
function mimeFromName(n) {
  const map = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp", ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation", ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
  return map[path.extname(String(n || "")).toLowerCase()] || "application/octet-stream";
}
function mimeFromDataUrl(v) { const m = String(v || "").match(/^data:([^;]+);base64,/i); return m ? m[1] : "image/png"; }
function prepareChatMessage(m) {
  return wantsGeneratedFile(m) ? `아래 요청에 맞는 문서 본문만 마크다운으로 바로 작성하세요.\n\n요청: ${m}` : m;
}
function wantsGeneratedFile(m) {
  const t = String(m || "");
  return /워드|엑셀|파워포인트|피피티|\bpptx?\b|\bdocx\b|\bxlsx\b|\bpdf\b|한글\s*파일|문서\s*파일|\.docx|\.xlsx|\.pptx|\.pdf/i.test(t) && /만들|생성|작성|첨부|보내|내려\s*받|다운로드|저장|줄래|줘|주세요|파일로/.test(t);
}
function makeDownloadableFile(message, text) {
  const body = String(text || "").replace(/\[VISUAL:[^\]]*\]|\[SIM_TOPIC:[^\]]*\]/gi, "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/^[-*]\s+/gm, "• ").trim();
  if (!body) return null;
  const isCsv = /엑셀|\bxlsx\b|\.xlsx|\.csv/i.test(message);
  const isTxt = /텍스트|\.txt\b|메모장/i.test(message) && !/워드|docx|문서/i.test(message);
  const kind = isCsv ? { ext: "csv", mime: "text/csv;charset=utf-8" } : isTxt ? { ext: "txt", mime: "text/plain;charset=utf-8" } : { ext: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
  const quoted = String(message || "").match(/[“"']([^“"']{1,80})[”"']/);
  const base = (quoted ? quoted[1] : "기관계_학습자료").replace(/[\\/:*?"<>|]/g, " ").trim() || "기관계_학습자료";
  const name = safeFileName(base.replace(/\.(docx|csv|txt|pdf|pptx|xlsx)$/i, "") + "." + kind.ext) || `기관계_학습자료.${kind.ext}`;
  const buf = kind.ext === "csv" ? Buffer.concat([Buffer.from("\uFEFF", "utf8"), Buffer.from(body, "utf8")]) : kind.ext === "txt" ? Buffer.from(body, "utf8") : buildDocx(body);
  return { name, kind: "document", mime: kind.mime, size: buf.length, url: `data:${kind.mime};base64,${buf.toString("base64")}` };
}
function buildDocx(text) {
  const paras = String(text).split(/\n/).map((l) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(l || " ")}</w:t></w:r></w:p>`).join("");
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;
  const ct = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
  return zipStore([
    { name: "[Content_Types].xml", data: Buffer.from(ct, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rels, "utf8") },
    { name: "word/document.xml", data: Buffer.from(docXml, "utf8") },
    { name: "word/_rels/document.xml.rels", data: Buffer.from(docRels, "utf8") },
  ]);
}
function escapeXml(v) { return String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function zipStore(entries) {
  const chunks = [], central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nb = Buffer.from(name, "utf8"), crc = crc32(data);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(20, 4); loc.writeUInt16LE(0x0800, 6);
    loc.writeUInt32LE(crc, 14); loc.writeUInt32LE(data.length, 18); loc.writeUInt32LE(data.length, 22); loc.writeUInt16LE(nb.length, 26);
    const lf = Buffer.concat([loc, nb, data]); chunks.push(lf);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(nb.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cen, nb])); offset += lf.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, end]);
}
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function defaultMessageFor(att) {
  return att.some((i) => i.mime.startsWith("image/")) ? "첨부한 기관계 그림을 보고 핵심 구조와 기능을 설명해 주세요." : "첨부한 자료를 읽고 기관계 학습에 도움이 되도록 정리해 주세요.";
}
function safeFileName(v) { const b = path.basename(String(v || "")).replace(/[\u0000-\u001f]/g, ""); return !b || b === "." || b === ".." ? "" : b.slice(0, 180); }
function isBase64DataUrl(v) {
  if (typeof v !== "string" || !v.startsWith("data:")) return false;
  const c = v.indexOf(";base64,");
  return c >= 5 && /^data:[a-z0-9.+\-\/]+$/i.test(v.slice(0, c)) && v.length > c + 8;
}
function missingSettings() {
  const m = [];
  if (!BASE_URL) m.push("ANYTHINGLLM_URL");
  if (!API_KEY) m.push("ANYTHINGLLM_API_KEY");
  if (!WORKSPACE_SLUG) m.push("ANYTHINGLLM_WORKSPACE_SLUG");
  return m;
}
function authError(s) { return `AnythingLLM Developer API 키가 올바르지 않습니다. (HTTP ${s})`; }
async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: controller.signal }); } finally { clearTimeout(timer); }
}
function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, settled = false;
    const fail = (e) => { if (!settled) { settled = true; reject(e); } };
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_JSON_BYTES) { const e = new Error("요청이 너무 큽니다."); e.name = "PayloadTooLargeError"; fail(e); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      try { settled = true; resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { fail(new SyntaxError("잘못된 JSON")); }
    });
    request.on("error", fail);
  });
}
function serveIndex(response) {
  fs.readFile(path.join(ROOT, "index.html"), "utf8", (error, content) => {
    if (error) return sendJson(response, 500, { error: "index.html을 읽을 수 없습니다." });
    const idx = content.lastIndexOf("</body>");
    const injected = idx !== -1 ? content.slice(0, idx) + '<script src="/lang-toggle.js"></script>\n' + content.slice(idx) : content + '\n<script src="/lang-toggle.js"></script>';
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(injected);
  });
}
function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}
function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const sep = t.indexOf("=");
    if (sep < 1) continue;
    const k = t.slice(0, sep).trim().replace(/^\uFEFF/, "");
    let v = t.slice(sep + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

server.on("error", (error) => {
  console.error(error.code === "EADDRINUSE" ? `포트 ${PORT}가 이미 사용 중입니다.` : error);
  process.exit(1);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("=========================================================");
  console.log("  GPT-6.3 Astra Mechanism Engine v3 (Light Textbook Tone)");
  console.log(`  브라우저 접속 주소: http://127.0.0.1:${PORT}`);
  console.log("=========================================================");
});
