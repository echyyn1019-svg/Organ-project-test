const { handleImageSimulation, normalizeImageScene } = require("./image-simulation.cjs");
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
const ASTRA_BLUEPRINT_TIMEOUT_MS = 55_000;
const ASTRA_BLUEPRINT_MAX_TOKENS = 8000;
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
   Hybrid 3D + 60fps Engine v2:
   Step 1) gpt-6.3-astra가 정밀 생리 설계도(JSON) 작성 (max 8000 tokens, 55s)
   Step 2) gpt-image-2.6-sunburst가 1024x1024 3D 의학 단면 PNG 생성
   Step 3) 검증된 서버 고정 60fps 실시간 수축·발광입자·슬라이더 플레이어 조립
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
    const astraModel = String(process.env.ASTRA_SIM_MODEL || "gpt-6.3-astra").trim();
    const imageModel = String(process.env.OPENAI_IMAGE_MODEL || "gpt-image-2.6-sunburst").trim();
    const id = randomUUID();
    const job = { id, status: "thinking", model: astraModel, chars: 0, topic, createdAt: Date.now() };
    astraJobs.set(id, job);

    sendJson(response, 202, { id: job.id, status: job.status, model: job.model, chars: 0 });
    void runHybridAstraJob(job, openAiKey, astraModel, imageModel, { topic, studyLevel, language, context });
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

async function runHybridAstraJob(job, apiKey, astraModel, imageModel, params) {
  const { topic, studyLevel, language, context } = params;
  const deadline = Date.now() + ASTRA_TOTAL_TIMEOUT_MS;

  try {
    // 1단계: gpt-6.3-astra로 정밀 생리 설계도 JSON 생성
    job.model = `1/2 ${astraModel}`;
    job.status = "thinking";
    const { systemPrompt, userPrompt } = buildBlueprintPrompts(topic, studyLevel, language, context);
    const jsonDeadline = Math.min(deadline - 20_000, Date.now() + ASTRA_BLUEPRINT_TIMEOUT_MS);
    const { text: rawBlueprint, finishReason } = await callAstraJson(
      apiKey, astraModel, systemPrompt, userPrompt, jsonDeadline,
      (chars) => { job.status = "coding"; job.chars = chars; }
    );

    const cleaned = stripThinkingBlocks(rawBlueprint);
    const parsed = parseLooseJson(cleaned);
    const blueprint = normalizeHybridBlueprint(parsed, topic, studyLevel, language);

    if (!blueprint) {
      const reason = !cleaned
        ? (finishReason === "length" ? "토큰 한도 도달로 응답 비어 있음" : "응답 비어 있음")
        : !parsed
          ? (finishReason === "length" ? "JSON 출력이 중간에 잘림" : "JSON 파싱 실패")
          : "필수 항목(구조/단계) 누락";
      console.warn(
        "[Hybrid Blueprint 실패]",
        JSON.stringify({
          model: astraModel,
          finishReason,
          rawLen: cleaned.length,
          parsedKeys: parsed && typeof parsed === "object" ? Object.keys(parsed) : null,
          preview: cleaned.slice(0, 260),
        })
      );
      throw new Error(language === "en"
        ? `Could not compose the mechanism blueprint (${reason}). Please try again.`
        : `생리 메커니즘 설계도를 구성하지 못했습니다 (${reason}). 다시 시도해 주세요.`);
    }

    // 2단계: gpt-image-2.6으로 1024x1024 3D 의학 단면 PNG 생성
    job.model = `2/2 ${imageModel} (3D)`;
    job.status = "thinking";
    const imgPrompt = buildHybridImagePrompt(blueprint, topic, studyLevel);
    const imageDataUrl = await generateHybridPng(apiKey, imageModel, imgPrompt, deadline);

    // 3단계: 검증된 60fps 인터랙티브 3D 플레이어 HTML 조립
    job.html = buildHybridSimHtml(blueprint, imageDataUrl, studyLevel, language);
    job.model = `${astraModel} + ${imageModel}`;
    job.status = "complete";
  } catch (err) {
    console.warn("Hybrid 시뮬레이션 실패:", job.model, err?.message || err);
    job.status = "failed";
    job.error = formatOpenAiErrorMessage(err, job.model, language);
  } finally {
    job.finishedAt = Date.now();
  }
}

function buildBlueprintPrompts(topic, studyLevel, language, context) {
  const isEn = language === "en";
  const levelRule = isEn
    ? (studyLevel === "middle"
        ? "Middle School Science: use clear, intuitive everyday words; avoid ATP, ADH, membrane potential, or negative feedback."
        : "High School Biology: accurately represent enzymes, hormones, transport directions, barriers, and organ integration.")
    : (studyLevel === "middle"
        ? "중학교 과학 수준: 쉬운 우리말과 직관적 인과관계를 사용하고 ATP, ADH, 막전위, 음성 피드백 같은 고등 용어는 쓰지 마세요."
        : "고등학교 생명과학 수준: 효소·호르몬·여과장벽·이동 방향과 기관계 통합 기전을 정확히 반영하세요.");

  const systemPrompt = [
    "You design a scientifically accurate 3D medical cutaway + 60fps particle animation blueprint for a human biology simulation.",
    "OUTPUT ONLY ONE valid JSON object (no Markdown fences, no extra commentary). Keep values concise so the JSON finishes cleanly.",
    "SCOPE: Everyday foods, drinks, or stimuli affecting human organs (e.g., coffee/caffeine stimulating gastrin, gastric acid HCl, peristalsis, and relaxing lower esophageal sphincter; salty food affecting kidney water reabsorption; exercise affecting heart/lungs; alcohol in liver) are CORE human physiology topics—always design a vivid biological mechanism for them.",
    "COORDINATE SYSTEM: Square 0–100 grid (x=0 left, x=100 right, y=0 top, y=100 bottom). Place 4 to 6 key anatomical structures at well-spaced positions (x: 16–84, y: 16–80, radius: 10–20) inside the cutaway.",
    "MATERIALS (2 to 4 tracked substances): choose visual types from [\"rbc\", \"droplet\", \"gas\", \"large\", \"ion\"] and luminous hex colors (e.g., #5ef2c0, #ffd15c, #c9a8ff, #5ccbff, #ff5c77).",
    "SEQUENCE (3 steps): Each step MUST include concrete motion actions:",
    "- flow: {\"kind\":\"flow\",\"from\":\"ExactStructureName\",\"to\":\"ExactStructureName\",\"via\":[{\"x\":50,\"y\":50}],\"materials\":[\"ExactMaterialName\"]}",
    "- deform: {\"kind\":\"deform\",\"target\":\"ExactStructureName\",\"change\":\"contract|expand|open|close|pulse\"}",
    "- transform: {\"kind\":\"transform\",\"target\":\"ExactStructureName\",\"input\":\"ExactMaterialName\",\"output\":\"ExactMaterialName\"}",
    "SLIDERS (1 to 2 topic-relevant variables): each has label, min, max, default, unit, metricLabel, metricUnit.",
    "IMAGE PROMPT: Write `imagePrompt` in concise English (2–3 sentences) describing ONE 3D CGI medical cutaway illustration matching the exact structure coordinates on a deep dark navy background (#07111e), glossy realistic tissues, clear hollow lumens, and ZERO text, labels, arrows, or floating particles.",
    isEn
      ? "LANGUAGE: Write title, subtitle, explanation, structure names/roles, material names/roles, sequence titles/observations/process, slider labels, and concepts in clear academic ENGLISH."
      : "언어: imagePrompt만 영어로 작성하고, title, subtitle, explanation, structures, materials, sequence, sliders, concepts의 모든 화면 표시 텍스트는 자연스러운 한국어로 작성하세요."
  ].join("\n");

  const userPrompt = [
    "Level: " + levelRule,
    "Language: " + (isEn ? "English" : "Korean"),
    "Topic: " + topic,
    context ? "Reference context (facts only):\n" + context : "",
    'Return ONE valid JSON object matching this schema:\n{"title":"","subtitle":"","explanation":"","imagePrompt":"","sliders":[{"label":"","min":20,"max":180,"default":100,"unit":"%","metricLabel":"","metricUnit":""}],"materials":[{"name":"","type":"droplet","color":"#5ef2c0","role":""}],"structures":[{"name":"","role":"","x":28,"y":36,"radius":14}],"sequence":[{"title":"","observation":"","from":"","to":"","process":"","materials":[""],"structures":[""],"motion":[{"kind":"flow","from":"","to":"","via":[{"x":45,"y":42}],"materials":[""]},{"kind":"deform","target":"","change":"pulse"}]}],"concepts":[{"name":"","meaning":""}]}'
  ].filter(Boolean).join("\n\n");

  return { systemPrompt, userPrompt };
}

async function callAstraJson(apiKey, model, systemPrompt, userPrompt, deadline, onProgress) {
  const headers = { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" };
  const remainingMs = () => {
    const left = deadline - Date.now();
    if (left < 3000) { const e = new Error("timeout"); e.name = "AbortError"; throw e; }
    return left;
  };

  const runChat = async ({ stream, reasoningEffort, jsonMode }) => {
    const payload = {
      model,
      stream,
      max_completion_tokens: ASTRA_BLUEPRINT_MAX_TOKENS,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    };
    if (reasoningEffort) payload.reasoning_effort = reasoningEffort;
    if (jsonMode) payload.response_format = { type: "json_object" };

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
      max_output_tokens: ASTRA_BLUEPRINT_MAX_TOKENS,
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
    result = await runChat({ stream: true, reasoningEffort: "low", jsonMode: true });
    if (!result.text.trim() && deadline - Date.now() > 8000) {
      result = await runChat({ stream: false, reasoningEffort: "low", jsonMode: true });
    }
    return result;
  } catch (err) {
    const msg = String(err?.message || "");
    if (err.status === 404 || (err.status === 400 && /responses|not a chat model/i.test(msg))) {
      try {
        result = await runResponses({ stream: true, effort: "low" });
        if (!result.text.trim() && deadline - Date.now() > 8000) {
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
    if (err.status === 400 && /stream|verif|reasoning_effort|response_format|unsupported/i.test(msg)) {
      return await runChat({
        stream: !/stream|verif/i.test(msg),
        reasoningEffort: /reasoning_effort|unsupported/i.test(msg) ? "" : "low",
        jsonMode: !/response_format/i.test(msg),
      });
    }
    throw err;
  }
}

function parseLooseJson(text) {
  if (!text) return null;
  let cleaned = String(text).replace(/^\uFEFF/, "").trim();
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence && fence[1]) cleaned = fence[1].trim();

  const tryParse = (candidate) => {
    try { return JSON.parse(candidate); } catch {}
    try {
      const noTrailingComma = candidate.replace(/,\s*([}\]])/g, "$1");
      return JSON.parse(noTrailingComma);
    } catch {}
    return null;
  };

  const direct = tryParse(cleaned);
  if (direct && typeof direct === "object") return direct;

  const s = cleaned.indexOf("{");
  const e = cleaned.lastIndexOf("}");
  if (s !== -1 && e > s) {
    const sliced = tryParse(cleaned.slice(s, e + 1));
    if (sliced && typeof sliced === "object") return sliced;
  }
  return null;
}

function normalizeHybridBlueprint(raw, topic, studyLevel, language) {
  if (!raw || typeof raw !== "object") return null;
  const isEn = language === "en";
  const palette = ["#5ef2c0", "#ffd15c", "#c9a8ff", "#5ccbff"];
  const validTypes = new Set(["rbc", "droplet", "gas", "large", "ion"]);
  const validChanges = new Set(["contract", "expand", "open", "close", "pulse"]);

  const title = simulationField(raw.title || raw.name, 72) || topic.slice(0, 60);
  const subtitle = simulationField(raw.subtitle || raw.system, 60) || (isEn ? "Human Physiology · 3D Cutaway" : "인체 생리학 · 3D 단면");
  const explanation =
    simulationField(raw.explanation || raw.summary || raw.mechanism || raw.description, 260) ||
    (isEn ? `Interactive physiological mechanism of ${title}.` : `${title}에서 일어나는 주요 생리학적 작용 과정입니다.`);

  const rawStructures = Array.isArray(raw.structures)
    ? raw.structures
    : (Array.isArray(raw.organs) ? raw.organs : (Array.isArray(raw.parts) ? raw.parts : []));
  const rawSequence = Array.isArray(raw.sequence)
    ? raw.sequence
    : (Array.isArray(raw.steps) ? raw.steps : (Array.isArray(raw.stages) ? raw.stages : []));
  const rawMaterials = Array.isArray(raw.materials)
    ? raw.materials
    : (Array.isArray(raw.substances) ? raw.substances : []);

  const fallbackPos = [[24, 30], [74, 30], [50, 52], [26, 68], [74, 68], [50, 22]];
  const structures = [];
  const structSeen = new Set();
  for (const item of rawStructures.slice(0, 7)) {
    const name = simulationField(typeof item === "string" ? item : (item?.name || item?.label), 28);
    if (!name || structSeen.has(name)) continue;
    structSeen.add(name);
    const fb = fallbackPos[structures.length % fallbackPos.length];
    const x = Number.isFinite(Number(item?.x)) ? Math.max(12, Math.min(88, Number(item.x))) : fb[0];
    const y = Number.isFinite(Number(item?.y)) ? Math.max(12, Math.min(82, Number(item.y))) : fb[1];
    const radius = Number.isFinite(Number(item?.radius)) ? Math.max(8, Math.min(24, Number(item.radius))) : 14;
    structures.push({ name, role: simulationField(item?.role || item?.description, 120) || name, x, y, radius });
  }

  // 구조 배열이 부족하면 sequence의 from/to/structures에서 자동 보완
  if (structures.length < 2) {
    for (const item of rawSequence) {
      const candidates = [item?.from, item?.to, ...(Array.isArray(item?.structures) ? item.structures : [])];
      for (const c of candidates) {
        const name = simulationField(c, 28);
        if (!name || structSeen.has(name) || structures.length >= 6) continue;
        structSeen.add(name);
        const fb = fallbackPos[structures.length % fallbackPos.length];
        structures.push({ name, role: name, x: fb[0], y: fb[1], radius: 14 });
      }
    }
  }
  if (structures.length < 2) return null;

  const materials = [];
  const matSeen = new Set();
  for (const item of rawMaterials.slice(0, 4)) {
    const name = simulationField(typeof item === "string" ? item : (item?.name || item?.label), 28);
    if (!name || matSeen.has(name)) continue;
    matSeen.add(name);
    const rawColor = typeof item?.color === "string" && /^#[0-9a-fA-F]{6}$/.test(item.color.trim())
      ? item.color.trim() : palette[materials.length % palette.length];
    let type = validTypes.has(item?.type) ? item.type : "droplet";
    if (/적혈구|혈구|red blood|rbc/i.test(name)) type = "rbc";
    else if (/단백질|알부민|protein|albumin/i.test(name)) type = "large";
    else if (/산소|이산화|o2|co2|oxygen|carbon/i.test(name)) type = "gas";
    materials.push({ name, type, color: rawColor, role: simulationField(item?.role || item?.description, 110) || name });
  }
  if (!materials.length) {
    materials.push({ name: isEn ? "Tracked Substance" : "이동 물질", type: "droplet", color: palette[0], role: "" });
  }

  const structMap = new Map(structures.map((s) => [s.name, s]));
  const matNames = new Set(materials.map((m) => m.name));
  const findStruct = (name) => {
    const clean = simulationField(name, 28);
    if (!clean) return null;
    if (structMap.has(clean)) return structMap.get(clean);
    for (const s of structures) {
      if (s.name.includes(clean) || clean.includes(s.name)) return s;
    }
    return null;
  };
  const findMat = (name) => {
    const clean = simulationField(name, 28);
    if (!clean) return "";
    if (matNames.has(clean)) return clean;
    for (const m of materials) {
      if (m.name.includes(clean) || clean.includes(m.name)) return m.name;
    }
    return "";
  };

  const sequence = [];
  for (const item of rawSequence.slice(0, 4)) {
    const stTitle = simulationField(item?.title || item?.name, 48);
    const obs = simulationField(item?.observation || item?.description || item?.caption || item?.detail, 180);
    if (!stTitle && !obs) continue;
    const fromS = findStruct(item?.from);
    const toS = findStruct(item?.to);
    const seqMats = (Array.isArray(item?.materials) ? item.materials : [])
      .map(findMat).filter(Boolean);
    const seqStructs = (Array.isArray(item?.structures) ? item.structures : [])
      .map((s) => findStruct(s)?.name).filter(Boolean);

    const motion = [];
    for (const act of Array.isArray(item?.motion) ? item.motion.slice(0, 5) : []) {
      if (act?.kind === "flow") {
        const a = findStruct(act.from);
        const b = findStruct(act.to);
        if (!a || !b || a === b) continue;
        const via = (Array.isArray(act.via) ? act.via.slice(0, 3) : [])
          .map((p) => (Number.isFinite(Number(p?.x)) && Number.isFinite(Number(p?.y))
            ? { x: Math.max(8, Math.min(92, Number(p.x))), y: Math.max(8, Math.min(86, Number(p.y))) } : null))
          .filter(Boolean);
        const amats = (Array.isArray(act.materials) ? act.materials : []).map(findMat).filter(Boolean);
        motion.push({
          kind: "flow", from: a.name, to: b.name, points: [a, ...via, b],
          materials: amats.length ? amats : (seqMats.length ? seqMats : [materials[0].name]),
        });
      } else if (act?.kind === "deform" && validChanges.has(act.change)) {
        const t = findStruct(act.target);
        if (t) motion.push({ kind: "deform", target: t.name, change: act.change });
      } else if (act?.kind === "transform") {
        const t = findStruct(act.target);
        const inp = findMat(act.input);
        const out = findMat(act.output);
        if (t && inp && out) motion.push({ kind: "transform", target: t.name, input: inp, output: out });
      }
    }

    if (!motion.some((m) => m.kind === "flow") && fromS && toS && fromS !== toS) {
      const mx = Math.max(10, Math.min(90, (fromS.x + toS.x) / 2 + (toS.y - fromS.y) * 0.14));
      const my = Math.max(10, Math.min(84, (fromS.y + toS.y) / 2 - (toS.x - fromS.x) * 0.14));
      motion.push({
        kind: "flow", from: fromS.name, to: toS.name,
        points: [fromS, { x: mx, y: my }, toS],
        materials: seqMats.length ? seqMats : [materials[0].name],
      });
    }
    sequence.push({
      title: stTitle || (isEn ? `Step ${sequence.length + 1}` : `단계 ${sequence.length + 1}`),
      observation: obs || stTitle,
      from: fromS ? fromS.name : "",
      to: toS ? toS.name : "",
      process: simulationField(item?.process, 64),
      materials: seqMats.length ? seqMats : [materials[0].name],
      structures: seqStructs.length ? [...new Set(seqStructs)] : [fromS?.name, toS?.name].filter(Boolean),
      motion,
    });
  }
  if (!sequence.length) return null;

  const sliders = [];
  for (const sl of Array.isArray(raw.sliders) ? raw.sliders.slice(0, 2) : []) {
    const label = simulationField(sl?.label || sl?.name, 36);
    if (!label) continue;
    const min = Number.isFinite(Number(sl?.min)) ? Number(sl.min) : 20;
    const max = Number.isFinite(Number(sl?.max)) && Number(sl.max) > min ? Number(sl.max) : 180;
    const def = Number.isFinite(Number(sl?.default)) ? Math.max(min, Math.min(max, Number(sl.default))) : Math.round((min + max) / 2);
    sliders.push({
      label, min, max, default: def,
      unit: simulationField(sl?.unit, 12) || "%",
      metricLabel: simulationField(sl?.metricLabel, 36) || (isEn ? "Response Index" : "반응 모형 지수"),
      metricUnit: simulationField(sl?.metricUnit, 12) || "%",
    });
  }
  if (!sliders.length) {
    sliders.push({
      label: isEn ? "Stimulus / Flow Intensity" : "자극 · 작용 강도",
      min: 30, max: 180, default: 100, unit: "%",
      metricLabel: isEn ? "Activity Model Index" : "생리 활성 모형 지수", metricUnit: "%",
    });
  }

  const concepts = [];
  for (const c of Array.isArray(raw.concepts) ? raw.concepts.slice(0, 3) : []) {
    const name = simulationField(c?.name || c?.term, 44);
    const meaning = simulationField(c?.meaning || c?.definition, 130);
    if (name && meaning) concepts.push({ name, meaning });
  }

  return {
    title, subtitle, explanation,
    imagePrompt: simulationField(raw.imagePrompt || raw.framing, 900),
    sliders, materials, structures, sequence, concepts,
  };
}

function buildHybridImagePrompt(blueprint, topic, studyLevel) {
  const layoutSummary = blueprint.structures.map((s) => `${s.name} at [${Math.round(s.x)}, ${Math.round(s.y)}] (radius ${Math.round(s.radius)})`).join("; ");
  return [
    "Render ONE ultra-crisp, textbook-grade 3D CGI medical cutaway illustration in a square 1:1 composition for a " + (studyLevel === "middle" ? "middle school" : "high school") + " human biology simulation.",
    "VISUAL STYLE: High-end 3D educational medical animation (Blender / Cinema4D anatomy style, soft volumetric studio rim lighting, realistic glossy moist tissues, subsurface scattering, translucent cutaway walls exposing hollow lumens, folds, pores, membranes, or valves clearly).",
    "BACKGROUND: Clean, uniform deep dark slate-navy background (#07111e to #0b182a) with soft radial ambient lighting behind the organ so the anatomy pops vividly.",
    "EXACT LAYOUT ON 0–100 GRID (x=0 left, y=0 top): " + layoutSummary + ".",
    blueprint.imagePrompt ? "SPECIFIC ANATOMICAL SCENE: " + blueprint.imagePrompt : "TOPIC: " + topic,
    "CRITICAL NEGATIVE CONSTRAINTS: Draw ZERO text, ZERO letters, ZERO numbers, ZERO labels, ZERO callout lines, ZERO arrows, ZERO legends, and ZERO floating dots or particles—our 60fps interactive engine renders all moving substances and labels cleanly on top."
  ].join("\n");
}

async function generateHybridPng(apiKey, imageModel, prompt, deadline) {
  const left = deadline - Date.now();
  if (left < 5000) { const e = new Error("timeout"); e.name = "AbortError"; throw e; }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), left);
  try {
    const res = await fetch("https://api.openai.com/v1/images/generations", {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        model: imageModel,
        n: 1,
        size: "1024x1024",
        quality: "high",
        output_format: "png",
        prompt,
      }),
    });

    if (!res.ok) {
      const raw = await res.text().catch(() => "");
      let j = {};
      try { j = JSON.parse(raw); } catch {}
      const err = new Error(String(j?.error?.message || raw.slice(0, 220)));
      err.status = res.status;
      throw err;
    }

    const data = await res.json();
    const b64 = data?.data?.[0]?.b64_json;
    if (typeof b64 === "string" && b64.length > 200) {
      return "data:image/png;base64," + b64;
    }
    const url = data?.data?.[0]?.url;
    if (typeof url === "string" && url.startsWith("https://")) {
      const imgRes = await fetch(url, { signal: controller.signal });
      if (imgRes.ok) {
        const buf = Buffer.from(await imgRes.arrayBuffer());
        return "data:image/png;base64," + buf.toString("base64");
      }
    }
    throw new Error("생성된 3D 단면 이미지 데이터를 읽지 못했습니다.");
  } finally {
    clearTimeout(timer);
  }
}

function safeJsonEmbed(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

function buildHybridSimHtml(blueprint, imageDataUrl, studyLevel, language) {
  const isEn = language === "en";
  const ui = isEn
    ? {
        levelBadge: studyLevel === "middle" ? "Middle School Science" : "High School Biology",
        mech: "Core Mechanism",
        stepsTitle: "Process Steps",
        stepsHint: "Click any step to focus",
        allFlow: "All Flow",
        autoSteps: "Auto Steps",
        pause: "Pause",
        play: "Play",
        labelsOn: "Labels On",
        labelsOff: "Labels Off",
        speed: "Speed",
        concepts: "Key Concepts",
        modelNote: "Conceptual Model Index",
        liveBadge: "3D Cutaway · 60fps"
      }
    : {
        levelBadge: studyLevel === "middle" ? "중학교 과학" : "고등학교 생명과학",
        mech: "핵심 기전",
        stepsTitle: "작용 과정",
        stepsHint: "단계를 눌러 자세히 보기",
        allFlow: "전체 흐름",
        autoSteps: "단계 순환",
        pause: "일시정지",
        play: "재생",
        labelsOn: "라벨 표시",
        labelsOff: "라벨 숨김",
        speed: "속도",
        concepts: "핵심 개념",
        modelNote: "개념 모형 지수",
        liveBadge: "3D 단면 · 60fps"
      };

  const payload = { ...blueprint, image: imageDataUrl, ui };

  return [
    "<!doctype html>",
    '<html lang="' + (isEn ? "en" : "ko") + '">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>" + escapeXml(blueprint.title) + "</title>",
    "<style>",
    "*{box-sizing:border-box}html,body{margin:0;min-height:100%;background:#07111e;color:#e6f0fa;font-family:'Pretendard','Malgun Gothic','Apple SD Gothic Neo',sans-serif}",
    ".page{padding:14px 16px;display:flex;flex-direction:column;gap:12px}",
    ".top-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}",
    ".sub{font-size:11.5px;font-weight:700;color:#7dd3fc;letter-spacing:.02em;margin-bottom:2px}",
    ".top-head h1{margin:0;font-size:20px;font-weight:800;color:#f8fafc;letter-spacing:-.02em}",
    ".lvl-pill{padding:5px 12px;border-radius:999px;border:1px solid #2b4564;background:#0d1c30;color:#cbd5e1;font-size:12px;font-weight:700;white-space:nowrap}",
    ".grid{display:grid;grid-template-columns:minmax(300px,1.18fr) minmax(250px,0.82fr);gap:14px;align-items:start}",
    "@media(max-width:740px){.grid{grid-template-columns:1fr}}",
    ".stage-card{background:#0b182a;border:1px solid #1e334d;border-radius:16px;overflow:hidden;box-shadow:0 16px 38px rgb(0 0 0 / 45%)}",
    ".canvas-wrap{position:relative;width:100%;aspect-ratio:1/1;min-height:300px;background:#07111e;overflow:hidden}",
    "#simCanvas{display:block;width:100%;height:100%}",
    ".badge-live{position:absolute;top:10px;right:10px;padding:4px 10px;border-radius:999px;background:rgb(7 17 30 / 82%);border:1px solid #14b8a666;color:#5ef2c0;font-size:11px;font-weight:700;backdrop-filter:blur(6px)}",
    ".legend-bar{position:absolute;left:10px;right:10px;bottom:10px;display:flex;flex-wrap:wrap;justify-content:center;gap:6px;pointer-events:none}",
    ".leg-chip{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:rgb(7 17 30 / 86%);border:1px solid rgb(148 163 184 / 28%);font-size:11.5px;font-weight:700;color:#f1f5f9;backdrop-filter:blur(6px)}",
    ".leg-dot{width:9px;height:9px;border-radius:50%;box-shadow:0 0 8px currentColor}",
    ".ctrl-bar{padding:10px 12px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;border-top:1px solid #1b2f48;background:#0d1c30}",
    ".btn-row{display:flex;flex-wrap:wrap;gap:6px}",
    ".cbtn{border:1px solid #2b4564;background:#13263e;color:#dbeafe;border-radius:9px;padding:6px 10px;font-size:12px;font-weight:700;cursor:pointer;transition:.15s}",
    ".cbtn:hover{background:#1c3554}",
    ".cbtn.active{background:#0f766e;border-color:#14b8a6;color:#fff;box-shadow:0 0 12px #14b8a655}",
    ".spd{display:flex;align-items:center;gap:6px;font-size:12px;color:#94a3b8;font-weight:700}",
    ".spd select{background:#13263e;color:#f1f5f9;border:1px solid #2b4564;border-radius:8px;padding:4px 7px;font:inherit}",
    ".sliders{padding:10px 12px 12px;border-top:1px solid #1b2f48;background:#0a1626;display:grid;gap:10px}",
    ".sl-row{display:grid;gap:4px}",
    ".sl-head{display:flex;justify-content:space-between;align-items:center;font-size:12px;font-weight:700;color:#cbd5e1}",
    ".sl-val{color:#5ef2c0;font-variant-numeric:tabular-nums}",
    ".sl-row input[type=range]{width:100%;accent-color:#14b8a6;cursor:pointer}",
    ".metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-top:2px}",
    ".mcard{background:#0f2035;border:1px solid #1b314c;border-radius:10px;padding:7px 10px}",
    ".mcard span{display:block;font-size:10.5px;color:#94a3b8}",
    ".mcard strong{font-size:14px;color:#f8fafc;font-variant-numeric:tabular-nums}",
    ".side{display:flex;flex-direction:column;gap:12px}",
    ".card{background:#0b182a;border:1px solid #1e334d;border-radius:14px;padding:13px 14px}",
    ".card-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:8px}",
    ".card h2{margin:0;font-size:14px;color:#5ef2c0;font-weight:800}",
    ".card-hint{font-size:11px;color:#94a3b8}",
    ".exp{margin:0;font-size:13px;line-height:1.6;color:#dbeafe}",
    ".step-list{display:grid;gap:8px}",
    ".step-btn{width:100%;text-align:left;border:1px solid #1e3550;background:#0f2035;color:#cbd5e1;border-radius:12px;padding:10px 12px;cursor:pointer;transition:.15s}",
    ".step-btn:hover{border-color:#38bdf8}",
    ".step-btn.active{border-color:#5ef2c0;background:#112c3c;color:#fff;box-shadow:0 0 14px #14b8a62a}",
    ".step-top{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:800;margin-bottom:4px}",
    ".step-no{width:24px;height:24px;border-radius:999px;display:grid;place-items:center;font-size:11px;background:#1e3a5f;color:#7dd3fc;flex:0 0 auto}",
    ".step-btn.active .step-no{background:#0f766e;color:#fff}",
    ".step-obs{font-size:12.2px;line-height:1.5;color:#cbd5e1;padding-left:32px}",
    ".step-route{margin-top:4px;padding-left:32px;font-size:11px;color:#7dd3fc;font-weight:700}",
    ".concept-list{display:grid;gap:7px}",
    ".citem{background:#0f2035;border:1px solid #1b314c;border-radius:10px;padding:8px 10px}",
    ".citem strong{display:block;font-size:12.5px;color:#f8fafc;margin-bottom:2px}",
    ".citem span{font-size:11.8px;line-height:1.48;color:#94a3b8}",
    "</style>",
    "</head>",
    "<body>",
    '<div class="page">',
    '  <div class="top-head"><div><div class="sub" id="simSub"></div><h1 id="simTitle"></h1></div><span class="lvl-pill" id="lvlBadge"></span></div>',
    '  <div class="grid">',
    '    <div class="stage-card">',
    '      <div class="canvas-wrap"><canvas id="simCanvas" width="900" height="900"></canvas><span class="badge-live" id="liveBadge"></span><div class="legend-bar" id="legendBar"></div></div>',
    '      <div class="ctrl-bar">',
    '        <div class="btn-row">',
    '          <button class="cbtn active" id="btnAll" type="button"></button>',
    '          <button class="cbtn" id="btnAuto" type="button"></button>',
    '          <button class="cbtn" id="btnPlay" type="button"></button>',
    '          <button class="cbtn active" id="btnLabels" type="button"></button>',
    '        </div>',
    '        <label class="spd"><span id="spdLbl"></span><select id="spdSel"><option value="0.5">0.5x</option><option value="1" selected>1x</option><option value="1.5">1.5x</option><option value="2">2x</option></select></label>',
    '      </div>',
    '      <div class="sliders" id="slidersBox"></div>',
    '    </div>',
    '    <div class="side">',
    '      <div class="card"><div class="card-head"><h2 id="mechHead"></h2></div><p class="exp" id="mechExp"></p></div>',
    '      <div class="card"><div class="card-head"><h2 id="stepsHead"></h2><span class="card-hint" id="stepsHint"></span></div><div class="step-list" id="stepList"></div></div>',
    '      <div class="card" id="conceptsCard"><div class="card-head"><h2 id="conceptsHead"></h2></div><div class="concept-list" id="conceptList"></div></div>',
    '    </div>',
    '  </div>',
    '</div>',
    "<script>",
    "const DATA = " + safeJsonEmbed(payload) + ";",
    "(function(){",
    "  const ui = DATA.ui;",
    "  const canvas = document.getElementById('simCanvas');",
    "  const ctx = canvas.getContext('2d');",
    "  const S = 900, B = 512, STRIPS = 48;",
    "  const srcBuf = document.createElement('canvas'); srcBuf.width = B; srcBuf.height = B;",
    "  const srcCtx = srcBuf.getContext('2d');",
    "  const tmpBuf = document.createElement('canvas'); tmpBuf.width = B; tmpBuf.height = B;",
    "  const tmpCtx = tmpBuf.getContext('2d');",
    "  function esc(v){ return String(v || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }",
    "  document.getElementById('simSub').textContent = DATA.subtitle;",
    "  document.getElementById('simTitle').textContent = DATA.title;",
    "  document.getElementById('lvlBadge').textContent = ui.levelBadge;",
    "  document.getElementById('liveBadge').textContent = ui.liveBadge;",
    "  document.getElementById('mechHead').textContent = ui.mech;",
    "  document.getElementById('mechExp').textContent = DATA.explanation;",
    "  document.getElementById('stepsHead').textContent = ui.stepsTitle;",
    "  document.getElementById('stepsHint').textContent = ui.stepsHint;",
    "  document.getElementById('conceptsHead').textContent = ui.concepts;",
    "  document.getElementById('spdLbl').textContent = ui.speed;",
    "  const matMap = new Map();",
    "  (DATA.materials || []).forEach(m => matMap.set(m.name, m));",
    "  const structMap = new Map();",
    "  (DATA.structures || []).forEach(st => structMap.set(st.name, st));",
    "  const legendBar = document.getElementById('legendBar');",
    "  (DATA.materials || []).forEach(m => {",
    "    const el = document.createElement('span'); el.className = 'leg-chip';",
    "    el.innerHTML = '<i class=\"leg-dot\" style=\"background:' + m.color + ';color:' + m.color + '\"></i><span>' + esc(m.name) + '</span>';",
    "    legendBar.appendChild(el);",
    "  });",
    "  const conceptList = document.getElementById('conceptList');",
    "  if (!DATA.concepts || !DATA.concepts.length) document.getElementById('conceptsCard').style.display = 'none';",
    "  (DATA.concepts || []).forEach(c => {",
    "    const el = document.createElement('div'); el.className = 'citem';",
    "    el.innerHTML = '<strong>' + esc(c.name) + '</strong><span>' + esc(c.meaning) + '</span>';",
    "    conceptList.appendChild(el);",
    "  });",
    "  let mode = 'all', focusStep = -1, playing = true, showLabels = true, speed = 1, simTime = 0, lastTs = performance.now();",
    "  const sliderState = (DATA.sliders || []).map(sl => ({ ...sl, val: sl.default }));",
    "  const slidersBox = document.getElementById('slidersBox');",
    "  const metricEls = [];",
    "  sliderState.forEach((sl, idx) => {",
    "    const row = document.createElement('div'); row.className = 'sl-row';",
    "    row.innerHTML = '<div class=\"sl-head\"><span>' + esc(sl.label) + '</span><span class=\"sl-val\" id=\"sv' + idx + '\">' + sl.val + esc(sl.unit) + '</span></div>' +",
    "      '<input type=\"range\" min=\"' + sl.min + '\" max=\"' + sl.max + '\" value=\"' + sl.val + '\" id=\"sr' + idx + '\">';",
    "    slidersBox.appendChild(row);",
    "    row.querySelector('input').addEventListener('input', (e) => {",
    "      sl.val = Number(e.target.value);",
    "      document.getElementById('sv' + idx).textContent = sl.val + sl.unit;",
    "      updateMetrics();",
    "    });",
    "  });",
    "  const metricsRow = document.createElement('div'); metricsRow.className = 'metrics';",
    "  sliderState.forEach((sl, idx) => {",
    "    const mc = document.createElement('div'); mc.className = 'mcard';",
    "    mc.innerHTML = '<span>' + esc(sl.metricLabel) + ' (' + esc(ui.modelNote) + ')</span><strong id=\"mv' + idx + '\"></strong>';",
    "    metricsRow.appendChild(mc);",
    "    metricEls.push(mc.querySelector('strong'));",
    "  });",
    "  slidersBox.appendChild(metricsRow);",
    "  function intensityFactor() {",
    "    if (!sliderState.length) return 1;",
    "    let sum = 0;",
    "    sliderState.forEach(sl => { sum += (sl.val - sl.min) / Math.max(1, sl.max - sl.min); });",
    "    return 0.45 + (sum / sliderState.length) * 1.45;",
    "  }",
    "  function updateMetrics() {",
    "    sliderState.forEach((sl, idx) => {",
    "      const norm = Math.round(((sl.val - sl.min) / Math.max(1, sl.max - sl.min)) * 100);",
    "      if (metricEls[idx]) metricEls[idx].textContent = norm + (sl.metricUnit || '%');",
    "    });",
    "  }",
    "  updateMetrics();",
    "  const stepButtons = [];",
    "  const stepList = document.getElementById('stepList');",
    "  (DATA.sequence || []).forEach((seq, idx) => {",
    "    const b = document.createElement('button'); b.type = 'button'; b.className = 'step-btn';",
    "    const routeTxt = seq.from && seq.to ? (seq.from + ' → ' + seq.to + (seq.process ? ' · ' + seq.process : '')) : (seq.process || '');",
    "    b.innerHTML = '<div class=\"step-top\"><span class=\"step-no\">0' + (idx + 1) + '</span><span>' + esc(seq.title) + '</span></div>' +",
    "      '<div class=\"step-obs\">' + esc(seq.observation) + '</div>' +",
    "      (routeTxt ? '<div class=\"step-route\">' + esc(routeTxt) + '</div>' : '');",
    "    b.addEventListener('click', () => { mode = 'step'; focusStep = idx; updateButtons(); });",
    "    stepList.appendChild(b); stepButtons.push(b);",
    "  });",
    "  const btnAll = document.getElementById('btnAll'), btnAuto = document.getElementById('btnAuto');",
    "  const btnPlay = document.getElementById('btnPlay'), btnLabels = document.getElementById('btnLabels');",
    "  function updateButtons() {",
    "    btnAll.textContent = ui.allFlow; btnAuto.textContent = ui.autoSteps;",
    "    btnPlay.textContent = playing ? ui.pause : ui.play; btnLabels.textContent = showLabels ? ui.labelsOn : ui.labelsOff;",
    "    btnAll.classList.toggle('active', mode === 'all'); btnAuto.classList.toggle('active', mode === 'auto');",
    "    btnLabels.classList.toggle('active', showLabels);",
    "    const activeIdx = mode === 'auto' ? Math.floor((simTime / 4.2) % Math.max(1, DATA.sequence.length)) : focusStep;",
    "    stepButtons.forEach((b, i) => b.classList.toggle('active', mode !== 'all' && i === activeIdx));",
    "  }",
    "  btnAll.addEventListener('click', () => { mode = 'all'; focusStep = -1; updateButtons(); });",
    "  btnAuto.addEventListener('click', () => { mode = 'auto'; updateButtons(); });",
    "  btnPlay.addEventListener('click', () => { playing = !playing; updateButtons(); });",
    "  btnLabels.addEventListener('click', () => { showLabels = !showLabels; updateButtons(); });",
    "  document.getElementById('spdSel').addEventListener('change', (e) => { speed = Number(e.target.value) || 1; });",
    "  updateButtons();",
    "  function roundBox(c, x, y, w, h, r) {",
    "    if (c.roundRect) { c.beginPath(); c.roundRect(x, y, w, h, r); return; }",
    "    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);",
    "    c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();",
    "  }",
    "  function buildSpline(rawPts) {",
    "    const pts = rawPts.map(p => ({ x: (p.x / 100) * S, y: (p.y / 100) * S }));",
    "    if (pts.length < 2) return null;",
    "    const samples = [], stepsPerSeg = 26;",
    "    for (let i = 0; i < pts.length - 1; i++) {",
    "      const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];",
    "      for (let j = 0; j <= stepsPerSeg; j++) {",
    "        if (i > 0 && j === 0) continue;",
    "        const t = j / stepsPerSeg, t2 = t * t, t3 = t2 * t;",
    "        const x = 0.5 * ((2 * p1.x) + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);",
    "        const y = 0.5 * ((2 * p1.y) + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);",
    "        samples.push({ x, y });",
    "      }",
    "    }",
    "    const cum = [0]; let total = 0;",
    "    for (let i = 1; i < samples.length; i++) { total += Math.hypot(samples[i].x - samples[i - 1].x, samples[i].y - samples[i - 1].y); cum.push(total); }",
    "    if (total < 1) return null;",
    "    function at(u) {",
    "      const target = Math.max(0, Math.min(1, u)) * total; let lo = 0, hi = cum.length - 1;",
    "      while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (cum[mid] <= target) lo = mid; else hi = mid; }",
    "      const span = cum[hi] - cum[lo] || 1, frac = (target - cum[lo]) / span;",
    "      return { x: samples[lo].x + (samples[hi].x - samples[lo].x) * frac, y: samples[lo].y + (samples[hi].y - samples[lo].y) * frac, ang: Math.atan2(samples[hi].y - samples[lo].y, samples[hi].x - samples[lo].x) };",
    "    }",
    "    return { samples, total, at };",
    "  }",
    "  const compiledSteps = (DATA.sequence || []).map((seq, idx) => {",
    "    const flows = [], deforms = [], transforms = [];",
    "    (seq.motion || []).forEach(m => {",
    "      if (m.kind === 'flow' && Array.isArray(m.points) && m.points.length >= 2) {",
    "        const sp = buildSpline(m.points);",
    "        if (sp) flows.push({ spline: sp, materials: m.materials || seq.materials || [] });",
    "      } else if (m.kind === 'deform') {",
    "        const st = structMap.get(m.target); if (st) deforms.push({ st, change: m.change });",
    "      } else if (m.kind === 'transform') {",
    "        const st = structMap.get(m.target); if (st) transforms.push({ st, input: m.input, output: m.output });",
    "      }",
    "    });",
    "    return { idx, flows, deforms, transforms, structures: seq.structures || [] };",
    "  });",
    "  const bgImg = new Image(); let imgLoaded = false;",
    "  function onImgReady() { if (imgLoaded || !bgImg.naturalWidth) return; srcCtx.drawImage(bgImg, 0, 0, B, B); imgLoaded = true; }",
    "  bgImg.onload = onImgReady; bgImg.src = DATA.image; if (bgImg.complete) onImgReady();",
    "  function drawLivingOrgan(t, activeIdx, kFac) {",
    "    if (!imgLoaded) return;",
    "    const defs = [];",
    "    compiledSteps.forEach(st => {",
    "      const w = (mode === 'all' ? 1 : (st.idx === activeIdx ? 1.3 : 0.2)) * (0.7 + kFac * 0.4);",
    "      st.deforms.forEach(d => defs.push({ cx: d.st.x / 100, cy: d.st.y / 100, r: Math.max(0.14, (d.st.radius || 14) / 100), change: d.change, w }));",
    "    });",
    "    tmpCtx.fillStyle = '#07111e'; tmpCtx.fillRect(0, 0, B, B);",
    "    const sh = B / STRIPS;",
    "    for (let i = 0; i < STRIPS; i++) {",
    "      const ny = (i + 0.5) / STRIPS, edge = Math.sin(Math.PI * ny);",
    "      let sx = 1 + Math.sin(t * 2.4 - ny * 7.2) * 0.013 * edge;",
    "      let dx = Math.sin(t * 2.0 - ny * 5.8) * 2.2 * edge;",
    "      for (let k = 0; k < defs.length; k++) {",
    "        const d = defs[k], wy = Math.exp(-Math.pow((ny - d.cy) / (d.r * 0.95), 2)) * edge * d.w;",
    "        let amp = d.change === 'contract' || d.change === 'close' ? -0.052 * (0.5 - 0.5 * Math.cos(t * 3.6 - (ny - d.cy) * 8)) * wy",
    "          : (d.change === 'expand' || d.change === 'open' ? 0.048 * (0.5 - 0.5 * Math.cos(t * 3.2)) * wy : -0.055 * Math.pow(0.5 + 0.5 * Math.sin(t * 4.5), 4) * wy);",
    "        sx += amp; dx += (0.5 - d.cx) * amp * B * 0.55;",
    "      }",
    "      sx = Math.max(0.91, Math.min(1.09, sx)); const dw = B * sx;",
    "      tmpCtx.drawImage(srcBuf, 0, i * sh, B, sh + 1, (B - dw) / 2 + dx, i * sh, dw, sh + 1.5);",
    "    }",
    "    const sw = B / STRIPS, dstW = S / STRIPS;",
    "    for (let j = 0; j < STRIPS; j++) {",
    "      const nx = (j + 0.5) / STRIPS, edge = Math.sin(Math.PI * nx);",
    "      let sy = 1 + Math.cos(t * 2.1 - nx * 5.2) * 0.011 * edge;",
    "      let dy = Math.sin(t * 1.8 - nx * 4.8) * 1.9 * edge;",
    "      for (let k = 0; k < defs.length; k++) {",
    "        const d = defs[k], wx = Math.exp(-Math.pow((nx - d.cx) / (d.r * 0.95), 2)) * edge * d.w;",
    "        let amp = d.change === 'contract' || d.change === 'close' ? -0.036 * (0.5 - 0.5 * Math.cos(t * 3.6)) * wx",
    "          : (d.change === 'expand' || d.change === 'open' ? 0.038 * (0.5 - 0.5 * Math.cos(t * 3.2)) * wx : -0.044 * Math.pow(0.5 + 0.5 * Math.sin(t * 4.5), 4) * wx);",
    "        sy += amp; dy += (0.5 - d.cy) * amp * B * 0.45;",
    "      }",
    "      sy = Math.max(0.92, Math.min(1.08, sy)); const dh = S * sy;",
    "      ctx.drawImage(tmpBuf, j * sw, 0, sw + 1, B, j * dstW, (S - dh) / 2 + dy * (S / B), dstW + 1.5, dh);",
    "    }",
    "  }",
    "  function drawParticle(x, y, ang, mat, alpha, roll) {",
    "    const col = mat?.color || '#5ef2c0', type = mat?.type || 'droplet';",
    "    ctx.save(); ctx.globalAlpha = alpha;",
    "    if (type === 'rbc') {",
    "      ctx.translate(x, y); ctx.rotate(ang + Math.sin(roll) * 0.25); ctx.scale(1, 0.72 + 0.28 * Math.abs(Math.cos(roll)));",
    "      ctx.shadowColor = '#f43f5e'; ctx.shadowBlur = 10;",
    "      const g = ctx.createRadialGradient(-3, -2, 1, 0, 0, 11);",
    "      g.addColorStop(0, '#fda4af'); g.addColorStop(0.5, '#e11d48'); g.addColorStop(1, '#881337');",
    "      ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(0, 0, 10.5, 6.8, 0, 0, Math.PI * 2); ctx.fill();",
    "      ctx.fillStyle = 'rgba(120,16,45,0.75)'; ctx.beginPath(); ctx.ellipse(0, 0, 4.6, 2.7, 0, 0, Math.PI * 2); ctx.fill();",
    "    } else if (type === 'gas') {",
    "      ctx.translate(x, y); ctx.rotate(ang + roll * 0.4); ctx.shadowColor = col; ctx.shadowBlur = 12; ctx.fillStyle = col;",
    "      ctx.fillRect(-3.6, -1.1, 7.2, 2.2); ctx.beginPath(); ctx.arc(-4.2, 0, 3.6, 0, Math.PI * 2); ctx.arc(4.2, 0, 3.6, 0, Math.PI * 2); ctx.fill();",
    "      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(-5, -1, 1.3, 0, Math.PI * 2); ctx.arc(3.4, -1, 1.3, 0, Math.PI * 2); ctx.fill();",
    "    } else if (type === 'large') {",
    "      ctx.shadowColor = col; ctx.shadowBlur = 14;",
    "      const g = ctx.createRadialGradient(x - 3, y - 3, 1, x, y, 9.5);",
    "      g.addColorStop(0, '#ffffff'); g.addColorStop(0.45, col); g.addColorStop(1, col + '66');",
    "      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, 9.2, 0, Math.PI * 2); ctx.fill();",
    "    } else {",
    "      ctx.shadowColor = col; ctx.shadowBlur = 14;",
    "      const g = ctx.createRadialGradient(x - 2, y - 2, 0.8, x, y, 6.2);",
    "      g.addColorStop(0, '#ffffff'); g.addColorStop(0.4, col); g.addColorStop(1, col + '55');",
    "      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, 5.8, 0, Math.PI * 2); ctx.fill();",
    "    }",
    "    ctx.restore();",
    "  }",
    "  function drawFlow(flow, t, emp, kFac) {",
    "    const sp = flow.spline;",
    "    const mats = (flow.materials || []).map(n => matMap.get(n)).filter(Boolean);",
    "    if (!mats.length) mats.push(DATA.materials[0]);",
    "    const primaryColor = mats[0]?.color || '#5ef2c0';",
    "    ctx.save();",
    "    ctx.beginPath(); sp.samples.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));",
    "    ctx.strokeStyle = primaryColor; ctx.globalAlpha = emp * 0.11; ctx.lineWidth = 24; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.stroke();",
    "    const chevCount = Math.max(2, Math.round(sp.total / 145));",
    "    for (let c = 0; c < chevCount; c++) {",
    "      const u = ((t * 0.24 * kFac) + c / chevCount) % 1, pt = sp.at(u);",
    "      ctx.save(); ctx.translate(pt.x, pt.y); ctx.rotate(pt.ang); ctx.globalAlpha = emp * Math.sin(u * Math.PI) * 0.56;",
    "      ctx.strokeStyle = '#ffffff'; ctx.shadowColor = primaryColor; ctx.shadowBlur = 10; ctx.lineWidth = 2.4; ctx.lineCap = 'round';",
    "      ctx.beginPath(); ctx.moveTo(-6, -5.5); ctx.lineTo(3, 0); ctx.lineTo(-6, 5.5); ctx.stroke(); ctx.restore();",
    "    }",
    "    const count = Math.max(8, Math.min(28, Math.round((sp.total / 30) * (0.65 + kFac * 0.5))));",
    "    for (let i = 0; i < count; i++) {",
    "      const mat = mats[i % mats.length];",
    "      const lane = ((i % 5) - 2) * 5.2, u = ((t * 0.30 * kFac) + i / count) % 1;",
    "      const fade = Math.min(1, u * 8, (1 - u) * 8) * emp;",
    "      const pt = sp.at(u), nx = -Math.sin(pt.ang), ny = Math.cos(pt.ang), wob = Math.sin(t * 4.4 + i * 1.9) * 2.8;",
    "      if (mat?.type !== 'rbc') {",
    "        for (let tr = 3; tr >= 1; tr--) {",
    "          const tp = sp.at(Math.max(0, u - tr * 0.017));",
    "          const tnx = -Math.sin(tp.ang), tny = Math.cos(tp.ang);",
    "          ctx.save(); ctx.globalAlpha = fade * (0.22 / tr); ctx.fillStyle = mat?.color || primaryColor;",
    "          ctx.beginPath(); ctx.arc(tp.x + tnx * (lane + wob), tp.y + tny * (lane + wob), 4.2 - tr * 0.75, 0, Math.PI * 2); ctx.fill(); ctx.restore();",
    "        }",
    "      }",
    "      drawParticle(pt.x + nx * (lane + wob), pt.y + ny * (lane + wob), pt.ang, mat, fade, t * 2.6 + i);",
    "    }",
    "    ctx.restore();",
    "  }",
    "  function drawTransformGlow(tr, t, emp) {",
    "    const cx = (tr.st.x / 100) * S, cy = (tr.st.y / 100) * S;",
    "    const mIn = matMap.get(tr.input), mOut = matMap.get(tr.output);",
    "    const cIn = mIn?.color || '#ffd15c', cOut = mOut?.color || '#5ef2c0';",
    "    const phase = (t * 0.9) % 1;",
    "    ctx.save(); ctx.translate(cx, cy);",
    "    const g = ctx.createRadialGradient(0, 0, 2, 0, 0, 32 + phase * 22);",
    "    g.addColorStop(0, cOut + '88'); g.addColorStop(0.55, cIn + '33'); g.addColorStop(1, '#00000000');",
    "    ctx.globalAlpha = emp * Math.sin(phase * Math.PI) * 0.72;",
    "    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, 32 + phase * 22, 0, Math.PI * 2); ctx.fill();",
    "    for (let k = 0; k < 5; k++) {",
    "      const a = (k / 5) * Math.PI * 2 + t * 1.1, dist = 8 + phase * 28;",
    "      drawParticle(Math.cos(a) * dist, Math.sin(a) * dist, a, phase < 0.45 ? mIn : mOut, emp * Math.sin(phase * Math.PI), t + k);",
    "    }",
    "    ctx.restore();",
    "  }",
    "  function drawLabels(activeStepIdx) {",
    "    if (!showLabels) return;",
    "    const activeNames = activeStepIdx >= 0 ? new Set((DATA.sequence[activeStepIdx]?.structures) || []) : null;",
    "    ctx.save(); ctx.font = '700 15.5px Pretendard, Malgun Gothic, sans-serif'; ctx.textBaseline = 'middle';",
    "    const boxes = (DATA.structures || []).map(st => {",
    "      const x = (st.x / 100) * S, y = (st.y / 100) * S;",
    "      const pw = ctx.measureText(st.name).width + 20, ph = 28;",
    "      const dx = x - S / 2, dy = y - S / 2, len = Math.hypot(dx, dy) || 1;",
    "      return {",
    "        st, x, y, pw, ph,",
    "        bx: Math.max(12, Math.min(S - pw - 12, x + (dx / len) * 38 - pw / 2)),",
    "        by: Math.max(14, Math.min(S - 76, y + (dy / len) * 38 - ph / 2)),",
    "        hot: !activeNames || activeNames.has(st.name)",
    "      };",
    "    });",
    "    boxes.sort((a, b) => a.by - b.by);",
    "    for (let i = 1; i < boxes.length; i++) {",
    "      const prev = boxes[i - 1], cur = boxes[i];",
    "      if (Math.abs((cur.bx + cur.pw / 2) - (prev.bx + prev.pw / 2)) < (cur.pw + prev.pw) / 2 + 8 && cur.by < prev.by + prev.ph + 6) {",
    "        cur.by = Math.min(S - 76, prev.by + prev.ph + 8);",
    "      }",
    "    }",
    "    boxes.forEach(b => {",
    "      ctx.globalAlpha = b.hot ? 0.94 : 0.36;",
    "      ctx.strokeStyle = b.hot ? 'rgba(94,242,192,0.85)' : 'rgba(148,163,184,0.45)'; ctx.lineWidth = 1.4;",
    "      ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.lineTo(b.bx + b.pw / 2, b.by + b.ph / 2); ctx.stroke();",
    "      ctx.fillStyle = b.hot ? '#5ef2c0' : '#94a3b8'; ctx.beginPath(); ctx.arc(b.x, b.y, 4, 0, Math.PI * 2); ctx.fill();",
    "      ctx.fillStyle = 'rgba(7,17,30,0.86)'; roundBox(ctx, b.bx, b.by, b.pw, b.ph, 9); ctx.fill(); ctx.stroke();",
    "      ctx.fillStyle = '#f8fafc'; ctx.textAlign = 'center'; ctx.fillText(b.st.name, b.bx + b.pw / 2, b.by + b.ph / 2 + 0.5);",
    "    });",
    "    ctx.restore();",
    "  }",
    "  let lastAutoIdx = -1;",
    "  function render(now) {",
    "    try {",
    "      const dt = Math.min(0.05, (now - lastTs) / 1000); lastTs = now;",
    "      const kFac = intensityFactor();",
    "      if (playing) simTime += dt * speed;",
    "      let activeIdx = -1;",
    "      if (mode === 'auto' && DATA.sequence.length) {",
    "        activeIdx = Math.floor((simTime / 4.2) % DATA.sequence.length);",
    "        if (activeIdx !== lastAutoIdx) { lastAutoIdx = activeIdx; updateButtons(); }",
    "      } else if (mode === 'step') { activeIdx = focusStep; }",
    "      ctx.clearRect(0, 0, S, S); ctx.fillStyle = '#07111e'; ctx.fillRect(0, 0, S, S);",
    "      drawLivingOrgan(simTime, activeIdx, kFac);",
    "      compiledSteps.forEach(st => {",
    "        const emp = mode === 'all' ? 1 : (st.idx === activeIdx ? 1 : 0.14);",
    "        st.flows.forEach(f => drawFlow(f, simTime, emp, kFac));",
    "        st.transforms.forEach(tr => drawTransformGlow(tr, simTime, emp));",
    "      });",
    "      drawLabels(activeIdx);",
    "    } catch (e) { console.error(e); }",
    "    requestAnimationFrame(render);",
    "  }",
    "  requestAnimationFrame(render);",
    "})();",
    "</scr" + "ipt>",
    "</body>",
    "</html>"
  ].join("\n");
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
    sendJson(response, 200, { html, topic });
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
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;overflow:hidden;">${snippet}</body></html>`;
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
  console.log("  Hybrid 3D + 60fps v2 (GPT-6.3 Astra + GPT-Image-2.6)");
  console.log(`  브라우저 접속 주소: http://127.0.0.1:${PORT}`);
  console.log("=========================================================");
});
