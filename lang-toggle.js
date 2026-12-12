// lang-toggle.js - 한/영 전환 버튼 및 API 언어 연동 모듈
(function () {
  "use strict";

  const DICT = {
    ko: {
      title: "인체 4대 기관계 AI 학습 · 시뮬레이터",
      subtitle: "소화계·순환계·호흡계·배설계의 구조와 통합적 작용",
      tabExplorer: "🫀 인체 탐색",
      tabBuiltin: "⚙️ 통합 시뮬레이터",
      tabAisim: "✨ AI 시뮬레이션",
      catAll: "전체 보기",
      catDigestive: "소화계",
      catCirculatory: "순환계",
      catRespiratory: "호흡계",
      catExcretory: "배설계",
      svgHint: "기관을 누르면 확대 장면과 기능 애니메이션이 열립니다.",
      presetIntegrated: "① 4대 기관계 통합 작용",
      presetGas: "② 폐포·조직 기체 교환",
      presetNephron: "③ 네프론 여과·재흡수·분비",
      customSimPlaceholder: "직접 시뮬레이션 주제를 입력하세요 (예: 심장 판막 개폐와 혈액 역류 방지)",
      mechanismBtn: "시뮬레이션 만들기",
      regenSimBtn: "🔄 다시 생성",
      saveSimBtn: "⬇ HTML 저장",
      tutorTitle: "AI 기관계 튜터",
      levelLabel: "학습 수준",
      levelMiddle: "중학교 과학",
      levelHigh: "고등학교 생명과학",
      saveChatBtn: "💾 대화 저장",
      loadChatBtn: "📂 불러오기",
      attachBtn: "+ 파일",
      chatPlaceholder: "기관계의 구조나 상호작용에 대해 질문해 보세요 (Enter 전송)",
      sendBtn: "보내기",
      organs: {
        mouth: "입·식도", lungs: "폐", vessels: "혈관", heart: "심장",
        liver: "간", stomach: "위", pancreas: "이자", kidney: "콩팥",
        large_intestine: "대장", small_intestine: "소장", bladder: "방광"
      },
      quickPrompts: [
        { label: "정맥혈 파란색 오개념", q: "정맥혈은 왜 파란색으로 그려지나요? 실제 혈액의 색과 함께 설명해 주세요." },
        { label: "운동 시 4대 기관계 상호작용", q: "격렬하게 운동할 때 소화계, 순환계, 호흡계, 배설계는 어떻게 통합적으로 작용하나요?" },
        { label: "소장 융털 양분 흡수 경로", q: "소장에서 흡수된 양분은 혈액을 통해 어떻게 온몸으로 이동하나요?" },
        { label: "콩팥의 거르기와 물 재흡수", q: "콩팥은 혈액에서 필요한 물질을 다시 흡수하고 오줌을 어떻게 만드나요?" }
      ]
    },
    en: {
      title: "Human Organ Systems AI Tutor · Simulator",
      subtitle: "Structure & Integrated Functions of Digestive, Circulatory, Respiratory & Excretory Systems",
      tabExplorer: "🫀 Body Explorer",
      tabBuiltin: "⚙️ Integrated Simulator",
      tabAisim: "✨ AI Simulation",
      catAll: "All Systems",
      catDigestive: "Digestive",
      catCirculatory: "Circulatory",
      catRespiratory: "Respiratory",
      catExcretory: "Excretory",
      svgHint: "Click any organ to view its close-up and functional animation.",
      presetIntegrated: "① 4 Organ Systems Integration",
      presetGas: "② Alveolar & Tissue Gas Exchange",
      presetNephron: "③ Nephron Filtration & Reabsorption",
      customSimPlaceholder: "Enter a physiological topic (e.g., Heart valve opening and preventing backflow)",
      mechanismBtn: "Create Simulation",
      regenSimBtn: "🔄 Regenerate",
      saveSimBtn: "⬇ Save HTML",
      tutorTitle: "AI Organ Systems Tutor",
      levelLabel: "Grade Level",
      levelMiddle: "Middle School Science",
      levelHigh: "High School Biology",
      saveChatBtn: "💾 Save Chat",
      loadChatBtn: "📂 Load Chat",
      attachBtn: "+ File",
      chatPlaceholder: "Ask about organ structures or system interactions (Press Enter)",
      sendBtn: "Send",
      organs: {
        mouth: "Mouth", lungs: "Lungs", vessels: "Vessels", heart: "Heart",
        liver: "Liver", stomach: "Stomach", pancreas: "Pancreas", kidney: "Kidney",
        large_intestine: "Colon", small_intestine: "Intestine", bladder: "Bladder"
      },
      quickPrompts: [
        { label: "Blue Vein Misconception", q: "Why is venous blood drawn in blue? Please explain along with the actual color of blood." },
        { label: "4 Systems During Exercise", q: "How do the digestive, circulatory, respiratory, and excretory systems work together during intense exercise?" },
        { label: "Nutrient Absorption in Villi", q: "How are nutrients absorbed in the small intestine villi transported throughout the body?" },
        { label: "Kidney Filtration & Water", q: "How do the kidneys filter blood, reabsorb essential substances, and produce urine?" }
      ]
    }
  };

  window.currentLang = localStorage.getItem("organ_ai_lang") || "ko";

  // 1. /api/chat, /api/simulate 요청에 현재 언어(language) 자동 포함
  const originalFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if ((url.includes("/api/chat") || url.includes("/api/simulate")) && init && typeof init.body === "string") {
      try {
        const payload = JSON.parse(init.body);
        payload.language = window.currentLang || "ko";
        init = Object.assign({}, init, { body: JSON.stringify(payload) });
      } catch (_) {}
    }
    return originalFetch.call(this, input, init);
  };

  function setText(selector, text) {
    const el = document.querySelector(selector);
    if (el && text) el.textContent = text;
  }

  function applyLanguage(lang) {
    window.currentLang = lang;
    localStorage.setItem("organ_ai_lang", lang);
    document.documentElement.lang = lang;
    const t = DICT[lang] || DICT.ko;

    document.title = t.title;
    setText("header .brand h1", t.title);
    setText("header .brand p", t.subtitle);
    setText('.tab-btn[data-tab="explorer"]', t.tabExplorer);
    setText('.tab-btn[data-tab="builtin"]', t.tabBuiltin);
    setText('.tab-btn[data-tab="aisim"]', t.tabAisim);

    setText('#catGroup .cat-btn[data-sys="all"]', t.catAll);
    setText('#catGroup .cat-btn[data-sys="digestive"]', t.catDigestive);
    setText('#catGroup .cat-btn[data-sys="circulatory"]', t.catCirculatory);
    setText('#catGroup .cat-btn[data-sys="respiratory"]', t.catRespiratory);
    setText('#catGroup .cat-btn[data-sys="excretory"]', t.catExcretory);
    setText(".svg-hint", t.svgHint);

    setText('[data-preset="integrated"]', t.presetIntegrated);
    setText('[data-preset="gas"]', t.presetGas);
    setText('[data-preset="nephron"]', t.presetNephron);

    const simInput = document.getElementById("customSimInput");
    if (simInput) simInput.placeholder = t.customSimPlaceholder;
    setText("#mechanismBtn", t.mechanismBtn);
    setText("#regenSimBtn", t.regenSimBtn);
    setText("#saveSimBtn", t.saveSimBtn);

    setText('section[aria-label="AI 튜터 채팅"] .panel-head h2', t.tutorTitle);
    setText(".study-level-control span", t.levelLabel);
    setText('#studyLevel option[value="middle"]', t.levelMiddle);
    setText('#studyLevel option[value="high"]', t.levelHigh);
    setText("#saveChatBtn", t.saveChatBtn);
    setText("#loadChatBtn", t.loadChatBtn);
    setText("#attachBtn", t.attachBtn);

    const chatInput = document.getElementById("chatInput");
    if (chatInput) chatInput.placeholder = t.chatPlaceholder;
    setText("#sendBtn", t.sendBtn);

    // SVG 인체 도해 라벨 번역
    Object.entries(t.organs).forEach(([id, label]) => {
      const textEl = document.querySelector(`#organ-${id} .atlas-label`);
      if (textEl) textEl.textContent = label;
    });

    // 빠른 질문 버튼 번역
    const quickBtns = document.querySelectorAll(".quick-prompts .quick-btn");
    t.quickPrompts.forEach((item, idx) => {
      if (quickBtns[idx]) {
        quickBtns[idx].textContent = item.label;
        quickBtns[idx].dataset.q = item.q;
      }
    });

    const btn = document.getElementById("langToggleBtn");
    if (btn) btn.textContent = lang === "ko" ? "🌐 EN" : "🌐 한국어";
  }

  function initLangButton() {
    const meta = document.querySelector(".header-meta");
    if (!meta || document.getElementById("langToggleBtn")) return;

    const btn = document.createElement("button");
    btn.id = "langToggleBtn";
    btn.type = "button";
    btn.className = "btn-secondary";
    btn.style.cssText = "padding:6px 12px; border-radius:999px; font-size:12px; font-weight:700;";
    btn.addEventListener("click", () => {
      applyLanguage(window.currentLang === "ko" ? "en" : "ko");
    });
    meta.prepend(btn);
    applyLanguage(window.currentLang);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initLangButton);
  } else {
    initLangButton();
  }
})();
